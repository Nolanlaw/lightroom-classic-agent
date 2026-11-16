import fs from "node:fs";
import path from "node:path";
import {
  extractDevelopSnapshot,
  normalizeWinPath,
  resolveAndValidateWhitelist,
  verifyCatalogIdentity,
} from "./develop_whitelist.mjs";
import {
  DEFAULT_SERVER_JSON,
  LightroomMcpSession,
  capturePreviewsToDir,
  chunkArray,
  fetchPhotoMetadataBatched,
} from "./mcp_client.mjs";
import { StateJournal } from "./state_journal.mjs";

const MAX_VIRTUAL_COPY_BATCH = 25;
const MAX_METADATA_BATCH = 100;
const MAX_PREVIEW_BATCH = 20;

function parseArgs(argv) {
  const opts = {
    input: null,
    outDir: null,
    serverJson: DEFAULT_SERVER_JSON,
    toolsets: null,
    dryRunOnly: false,
    reconcile: false,
    allowMissing: false,
    previewSize: 512,
    timeoutMs: null,
    virtualCopyBatchSize: MAX_VIRTUAL_COPY_BATCH,
    copyBatchSize: 50,
    maxExportRounds: 10,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--input") opts.input = argv[++i];
    else if (a === "--out") opts.outDir = argv[++i];
    else if (a === "--server-json") opts.serverJson = argv[++i];
    else if (a === "--toolsets") opts.toolsets = argv[++i];
    else if (a === "--dry-run-only") opts.dryRunOnly = true;
    else if (a === "--reconcile") opts.reconcile = true;
    else if (a === "--allow-missing") opts.allowMissing = true;
    else if (a === "--preview-size") opts.previewSize = Number(argv[++i]);
    else if (a === "--timeout-ms") opts.timeoutMs = Number(argv[++i]);
    else if (a === "--vc-batch-size") opts.virtualCopyBatchSize = Math.min(25, Math.max(1, Number(argv[++i])));
    else if (a === "--copy-batch-size") opts.copyBatchSize = Math.min(1000, Math.max(1, Number(argv[++i])));
    else if (a === "--max-export-rounds") opts.maxExportRounds = Math.max(1, Number(argv[++i]));
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`Unknown CLI argument: ${a}`);
  }
  return opts;
}

function usageText() {
  return [
    "Usage: node src/batch_sync.mjs --input <manifest.json> --out <run_dir> [options]",
    "Options:",
    "  --server-json <path>     MCP server config JSON (default runtime/lightroom/server-edit.json)",
    "  --dry-run-only           Run preflight + copy_develop_settings(dry_run=true) only",
    "  --reconcile              Inspect existing journal.json via read-only catalog/disk checks before retry",
    "  --allow-missing          Continue other items if non-anchor catalog IDs are missing (default stops)",
    "  --preview-size <px>      Before/After JPEG preview longest edge 64..2048 (default 512)",
    "  --vc-batch-size <n>      Virtual copy batch size <= 25 (default 25)",
    "  --copy-batch-size <n>    copy_develop_settings target batch size (default 50, max 1000)",
    "  --timeout-ms <ms>        Optional client call timeout override (use >= 330000 for real LrC)",
  ].join("\n");
}

function buildCatalogIndex(photos) {
  const byId = new Map();
  const byNormPath = new Map();
  for (const p of photos) {
    if (p?.id !== undefined && p?.id !== null) byId.set(String(p.id), p);
    if (p?.path) byNormPath.set(normalizeWinPath(p.path), p);
  }
  return { byId, byNormPath };
}

function lookupCatalogPhoto(index, spec) {
  if (spec.photo_id !== undefined && spec.photo_id !== null) {
    const found = index.byId.get(String(spec.photo_id));
    if (found) return found;
  }
  if (spec.source_path) {
    return index.byNormPath.get(normalizeWinPath(spec.source_path)) ?? null;
  }
  return null;
}

function normalizeInputSpec(entry, catalogLookupMap) {
  if (typeof entry === "string" || typeof entry === "number") {
    const key = String(entry);
    const declared = catalogLookupMap.get(key) ?? catalogLookupMap.get(normalizeWinPath(key));
    if (declared) return { ...declared };
    return /^\d+$/.test(key) ? { photo_id: key, source_path: null } : { photo_id: null, source_path: key };
  }
  if (!entry || typeof entry !== "object") {
    throw new Error(`Invalid photo specification: ${JSON.stringify(entry)}`);
  }
  const declared =
    (entry.photo_id !== undefined && catalogLookupMap.get(String(entry.photo_id))) ||
    (entry.source_path && catalogLookupMap.get(normalizeWinPath(entry.source_path)));
  return {
    photo_id: entry.photo_id !== undefined && entry.photo_id !== null ? String(entry.photo_id) : declared?.photo_id ?? null,
    source_path: entry.source_path ?? declared?.source_path ?? null,
    label: entry.label ?? declared?.label ?? null,
  };
}

function cropEqual(beforeCrop, afterCrop) {
  return JSON.stringify(beforeCrop ?? null) === JSON.stringify(afterCrop ?? null);
}

function snapshotFiles(dirPath) {
  if (!fs.existsSync(dirPath)) return new Map();
  const map = new Map();
  for (const name of fs.readdirSync(dirPath)) {
    const full = path.join(dirPath, name);
    const st = fs.statSync(full);
    if (st.isFile()) map.set(name, { path: full, size: st.size, mtimeMs: st.mtimeMs });
  }
  return map;
}

function diffNewFiles(beforeMap, afterMap) {
  const created = [];
  for (const [name, info] of afterMap.entries()) {
    const prev = beforeMap.get(name);
    if (!prev || prev.mtimeMs !== info.mtimeMs || prev.size !== info.size) {
      created.push({ filename: name, path: info.path, bytes: info.size });
    }
  }
  return created;
}

function compareValuesNear(a, b, tol = 1e-3) {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  return Math.abs(Number(a) - Number(b)) <= tol;
}

async function reconcileTimedOutJournal(session, journal) {
  const pending = journal.findTimedOutBatches();
  const actions = [];

  for (const batch of pending) {
    if (batch.kind === "create_virtual_copies") {
      const masterIds = batch.master_ids ?? [];
      const existingBefore = batch.existing_copy_ids_by_master ?? {};
      const { photos } = await fetchPhotoMetadataBatched(session, masterIds, { sections: [] });
      const idx = buildCatalogIndex(photos);
      const reconciledCopies = [];
      const remainingMasters = [];

      for (const masterId of masterIds) {
        const meta = idx.byId.get(String(masterId));
        const prior = new Set((existingBefore[String(masterId)] ?? []).map(String));
        const currentCopies = (meta?.virtualCopy?.copyIds ?? []).map(String);
        const createdDelta = currentCopies.filter((cid) => !prior.has(cid));
        if (createdDelta.length > 0) {
          reconciledCopies.push({ master_id: String(masterId), copy_id: createdDelta[createdDelta.length - 1], newly_observed: createdDelta });
        } else {
          remainingMasters.push(String(masterId));
        }
      }
      journal.upsertBatch(batch.key, {
        status: remainingMasters.length === 0 ? "reconciled_complete" : "reconciled_partial",
        reconciled_at: new Date().toISOString(),
        reconciled_copies: reconciledCopies,
        remaining_master_ids: remainingMasters,
      });
      actions.push({ batchKey: batch.key, kind: batch.kind, reconciledCopies, remainingMasters });
    } else if (batch.kind === "copy_develop_settings") {
      const targetIds = batch.target_ids ?? [];
      const expectedAnchor = batch.anchor_snapshot ?? {};
      const beforeById = batch.before_snapshots ?? {};
      const whitelist = batch.whitelist ?? [];
      const { photos } = await fetchPhotoMetadataBatched(session, targetIds, { sections: ["developSettings"] });
      const idx = buildCatalogIndex(photos);
      const appliedIds = [];
      const pendingIds = [];
      const indeterminateIds = [];

      for (const tid of targetIds) {
        const meta = idx.byId.get(String(tid));
        if (!meta) {
          pendingIds.push(String(tid));
          continue;
        }
        const current = extractDevelopSnapshot(meta);
        const before = beforeById[String(tid)] ?? {};
        const checks = [];
        if (whitelist.includes("Exposure2012") && expectedAnchor.exposure !== null) {
          checks.push(compareValuesNear(current.exposure, expectedAnchor.exposure, 0.01));
        }
        if (whitelist.includes("Temperature") && expectedAnchor.temperature !== null) {
          checks.push(compareValuesNear(current.temperature, expectedAnchor.temperature, 1));
        }
        if (whitelist.includes("Tint") && expectedAnchor.tint !== null) {
          checks.push(compareValuesNear(current.tint, expectedAnchor.tint, 1));
        }
        if (checks.length > 0 && checks.every(Boolean)) {
          appliedIds.push(String(tid));
        } else if (
          before.exposure === current.exposure &&
          before.temperature === current.temperature &&
          before.tint === current.tint
        ) {
          pendingIds.push(String(tid));
        } else {
          indeterminateIds.push(String(tid));
        }
      }

      journal.upsertBatch(batch.key, {
        status: pendingIds.length === 0 && indeterminateIds.length === 0 ? "reconciled_complete" : "reconciled_partial",
        reconciled_at: new Date().toISOString(),
        applied_ids: appliedIds,
        remaining_target_ids: pendingIds,
        indeterminate_ids: indeterminateIds,
      });
      actions.push({ batchKey: batch.key, kind: batch.kind, appliedIds, pendingIds, indeterminateIds });
    } else if (batch.kind === "export_photos") {
      const destDir = batch.destination_dir;
      const beforeFiles = new Map(Object.entries(batch.files_before ?? {}));
      const afterFiles = snapshotFiles(destDir);
      const detected = diffNewFiles(beforeFiles, afterFiles);
      journal.upsertBatch(batch.key, {
        status: detected.length >= (batch.target_ids?.length ?? 0) ? "reconciled_complete" : "reconciled_partial",
        reconciled_at: new Date().toISOString(),
        reconciled_files: detected,
      });
      actions.push({ batchKey: batch.key, kind: batch.kind, destination_dir: destDir, detectedFiles: detected });
    }
  }

  return actions;
}

export async function runBatchSync(options) {
  const manifestPath = path.resolve(options.input);
  const outDir = path.resolve(options.outDir);
  fs.mkdirSync(outDir, { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  if (!Array.isArray(manifest.groups) || manifest.groups.length === 0) {
    throw new Error("Manifest must contain a non-empty groups array.");
  }

  const catalogLookup = new Map();
  for (const item of manifest.catalog_photos ?? []) {
    if (item.photo_id !== undefined && item.photo_id !== null) {
      catalogLookup.set(String(item.photo_id), item);
    }
    if (item.source_path) {
      catalogLookup.set(normalizeWinPath(item.source_path), item);
    }
  }

  const journal = new StateJournal(path.join(outDir, "journal.json"), {
    workflow: "batch_sync",
    manifest_path: manifestPath,
    server_json: options.serverJson ? path.resolve(options.serverJson) : DEFAULT_SERVER_JSON,
  });

  const session = new LightroomMcpSession({
    serverJsonPath: options.serverJson,
    toolsetsOverride: options.toolsets,
    timeoutOverrideMs: options.timeoutMs,
    transportFactory: options.transportFactory,
  });

  try {
    await session.connect();
    journal.recordEvent("mcp_connected", {
      server_json: session.serverJsonPath,
      configured_toolsets: session.configuredToolsets,
      tool_count: session.listToolNames().length,
    });

    if (options.reconcile) {
      const actions = await reconcileTimedOutJournal(session, journal);
      const reconcileReport = {
        mode: "reconcile",
        reconciled_at: new Date().toISOString(),
        pending_count_checked: actions.length,
        actions,
      };
      const outPath = path.join(outDir, "reconcile_report.json");
      fs.writeFileSync(outPath, JSON.stringify(reconcileReport, null, 2), "utf8");
      return { exitCode: 0, reportPath: outPath, report: reconcileReport };
    }

    // Refuse starting a dirty write run while unresolved timeouts sit in journal.
    const unresolvedPrior = journal.findTimedOutBatches();
    if (unresolvedPrior.length > 0 && !options.dryRunOnly) {
      const actions = await reconcileTimedOutJournal(session, journal);
      const outPath = path.join(outDir, "reconcile_report.json");
      fs.writeFileSync(outPath, JSON.stringify({ mode: "auto_reconcile_on_dirty_journal", actions }, null, 2), "utf8");
      return {
        exitCode: 3,
        reportPath: outPath,
        report: {
          status: "reconcile_required_before_retry",
          message: "Existing journal had in_flight/timed_out batches. Reconciled read-only state; inspect reconcile_report.json before continuing.",
          actions,
        },
      };
    }

    const groupReports = [];
    const allPhotoStatuses = [];
    let hadFailure = false;
    let hadTimeoutReconciled = false;

    for (const group of manifest.groups) {
      const groupId = String(group.group_id ?? `group_${groupReports.length + 1}`);
      const whitelist = resolveAndValidateWhitelist(
        group.develop_whitelist ?? manifest.default_develop_whitelist,
        { allowPerspective: group.allow_perspective !== false }
      );

      const anchorSpec = normalizeInputSpec(group.anchor, catalogLookup);
      const targetSpecs = (group.targets ?? group.target_ids ?? []).map((t) => normalizeInputSpec(t, catalogLookup));
      if (targetSpecs.length === 0) {
        throw new Error(`Group "${groupId}" has no targets.`);
      }

      // 1. Preflight resolve + identity check (batched <= 100)
      const queryIds = [
        anchorSpec.photo_id ?? anchorSpec.source_path,
        ...targetSpecs.map((t) => t.photo_id ?? t.source_path),
      ];
      const { photos: preflightPhotos } = await fetchPhotoMetadataBatched(session, queryIds, {
        sections: ["developSettings"],
        batchSize: MAX_METADATA_BATCH,
      });
      const preflightIndex = buildCatalogIndex(preflightPhotos);

      const anchorMeta = lookupCatalogPhoto(preflightIndex, anchorSpec);
      if (!anchorMeta) {
        hadFailure = true;
        groupReports.push({
          group_id: groupId,
          status: "failed_anchor_missing",
          error: `Anchor photo missing in catalog: ${JSON.stringify(anchorSpec)}`,
        });
        continue;
      }
      const anchorIdentity = verifyCatalogIdentity(anchorSpec, anchorMeta);
      if (!anchorIdentity.ok) {
        hadFailure = true;
        groupReports.push({
          group_id: groupId,
          status: "failed_anchor_identity_mismatch",
          problems: anchorIdentity.problems,
        });
        continue;
      }

      const verifiedTargets = [];
      const failedPreflightTargets = [];
      for (const spec of targetSpecs) {
        const meta = lookupCatalogPhoto(preflightIndex, spec);
        if (!meta) {
          failedPreflightTargets.push({ input: spec, status: "missing_in_catalog", errors: ["Photo not found in active catalog"] });
          continue;
        }
        const identity = verifyCatalogIdentity(spec, meta);
        if (!identity.ok) {
          failedPreflightTargets.push({
            input: spec,
            resolved_id: String(meta.id),
            resolved_path: meta.path ?? null,
            status: "id_path_mismatch",
            errors: identity.problems,
          });
          continue;
        }
        verifiedTargets.push({ spec, meta, identity });
      }

      if (failedPreflightTargets.length > 0 && !options.allowMissing) {
        hadFailure = true;
        for (const bad of failedPreflightTargets) allPhotoStatuses.push({ group_id: groupId, ...bad });
        groupReports.push({
          group_id: groupId,
          status: "failed_preflight_identity",
          anchor_id: anchorIdentity.resolved_id,
          failed_targets: failedPreflightTargets,
        });
        continue;
      }

      const verifiedTargetIds = verifiedTargets.map((t) => t.identity.resolved_id);
      if (verifiedTargetIds.length === 0) {
        hadFailure = true;
        groupReports.push({ group_id: groupId, status: "failed_no_valid_targets" });
        continue;
      }

      // 2. Dry-run first (explicit whitelist guarantees no Crop and no GuardedMaskWrite failure on LrC 15.0)
      const dryRunRes = await session.call("copy_develop_settings", {
        source_id: anchorIdentity.resolved_id,
        target_ids: verifiedTargetIds,
        settings: whitelist,
        dry_run: true,
      });
      const dryRunData = dryRunRes.parsed ?? {};
      if (dryRunData.masks_would_be_copied) {
        throw new Error(`Safety violation: dry_run reported masks_would_be_copied=true for group "${groupId}"`);
      }

      if (options.dryRunOnly) {
        for (const t of verifiedTargets) {
          allPhotoStatuses.push({
            group_id: groupId,
            master_id: t.identity.resolved_id,
            effective_id: t.identity.resolved_id,
            source_path: t.identity.resolved_path,
            status: "dry_run_only",
            before: extractDevelopSnapshot(t.meta),
            after: null,
          });
        }
        groupReports.push({
          group_id: groupId,
          status: "dry_run_only",
          anchor_id: anchorIdentity.resolved_id,
          anchor_path: anchorIdentity.resolved_path,
          whitelist,
          dry_run: dryRunData,
        });
        continue;
      }

      // 3. Virtual copies (batched <= 25) + ID/path verification
      const useVirtualCopies = group.create_virtual_copies !== false;
      const targetRecords = verifiedTargets.map((t) => ({
        group_id: groupId,
        input: t.spec,
        master_id: t.identity.resolved_id,
        master_path: t.identity.resolved_path,
        effective_id: t.identity.resolved_id,
        copy_id: null,
        virtual_copy_verified: !useVirtualCopies,
        before: extractDevelopSnapshot(t.meta),
        after: null,
        crop_preserved: null,
        previews: { before: null, after: null },
        export_info: null,
        status: "pending",
        errors: [],
      }));

      if (useVirtualCopies) {
        const masterMap = new Map(targetRecords.map((r, i) => [r.master_id, { rec: r, meta: verifiedTargets[i].meta }]));
        for (const [bIdx, idBatch] of chunkArray(verifiedTargetIds, options.virtualCopyBatchSize).entries()) {
          const batchKey = `${groupId}:vc:${bIdx}`;
          const existingCopiesByMaster = {};
          for (const mid of idBatch) {
            existingCopiesByMaster[mid] = (masterMap.get(mid)?.meta?.virtualCopy?.copyIds ?? []).map(String);
          }
          journal.upsertBatch(batchKey, {
            kind: "create_virtual_copies",
            group_id: groupId,
            status: "in_flight",
            master_ids: idBatch,
            existing_copy_ids_by_master: existingCopiesByMaster,
          });

          let vcRes;
          try {
            vcRes = await session.call("create_virtual_copies", {
              photo_ids: idBatch,
              ...(group.copy_name ? { copy_name: group.copy_name } : {}),
            });
          } catch (err) {
            if (err.classification?.reconcileRequired) {
              journal.upsertBatch(batchKey, { status: "timed_out", error: err.message });
              const actions = await reconcileTimedOutJournal(session, journal);
              hadTimeoutReconciled = true;
              const recPath = path.join(outDir, "reconcile_report.json");
              fs.writeFileSync(recPath, JSON.stringify({ trigger_error: err.message, actions }, null, 2), "utf8");
              return { exitCode: 3, reportPath: recPath, report: { status: "timeout_reconciled", error: err.message, actions } };
            }
            journal.upsertBatch(batchKey, { status: "failed", error: err.message });
            throw err;
          }

          const vcData = vcRes.parsed ?? {};
          journal.upsertBatch(batchKey, { status: "completed", copies: vcData.copies ?? [], missing: vcData.missing ?? [] });
          for (const item of vcData.copies ?? []) {
            const entry = masterMap.get(String(item.master_id ?? item.photo_id));
            if (entry) {
              entry.rec.copy_id = String(item.copy_id);
              entry.rec.effective_id = String(item.copy_id);
            }
          }
        }

        // Verify newly created copy_id identities and read real BEFORE state of those copy IDs
        const copyIds = targetRecords.map((r) => r.copy_id).filter(Boolean);
        const { photos: copyMetaList } = await fetchPhotoMetadataBatched(session, copyIds, {
          sections: ["developSettings"],
          batchSize: MAX_METADATA_BATCH,
        });
        const copyIndex = buildCatalogIndex(copyMetaList);
        for (const rec of targetRecords) {
          const cmeta = rec.copy_id ? copyIndex.byId.get(rec.copy_id) : null;
          if (!cmeta) {
            rec.status = "failed_virtual_copy_missing";
            rec.errors.push(`Virtual copy ${rec.copy_id ?? "(none)"} could not be verified via get_photo_metadata.`);
            hadFailure = true;
            continue;
          }
          const idOk = String(cmeta.id) === String(rec.copy_id);
          const pathOk = normalizeWinPath(cmeta.path ?? "") === normalizeWinPath(rec.master_path);
          const vcFlagOk = cmeta.isVirtualCopy === true && String(cmeta.virtualCopy?.masterPhotoId ?? "") === rec.master_id;
          rec.virtual_copy_verified = idOk && pathOk && vcFlagOk;
          if (!rec.virtual_copy_verified) {
            rec.status = "failed_virtual_copy_identity";
            rec.errors.push(
              `VC verification failed: idOk=${idOk}, pathOk=${pathOk} (${cmeta.path}), vcFlagOk=${vcFlagOk} (master=${cmeta.virtualCopy?.masterPhotoId})`
            );
            hadFailure = true;
          } else {
            rec.before = extractDevelopSnapshot(cmeta);
          }
        }
      }

      const activeTargets = targetRecords.filter((r) => r.virtual_copy_verified);
      const effectiveIds = activeTargets.map((r) => r.effective_id);

      // 4. Capture BEFORE previews (anchor + effective targets)
      const beforePreviewDir = path.join(outDir, "previews", "before", groupId);
      const afterPreviewDir = path.join(outDir, "previews", "after", groupId);
      const beforePrev = await capturePreviewsToDir(
        session,
        [anchorIdentity.resolved_id, ...effectiveIds],
        beforePreviewDir,
        { size: options.previewSize, batchSize: MAX_PREVIEW_BATCH }
      );
      for (const rec of activeTargets) {
        rec.previews.before = beforePrev.savedById[rec.effective_id] ?? { error: beforePrev.failedById[rec.effective_id] ?? "missing" };
      }

      // 5. Execute copy_develop_settings (dry_run=false) in batches with timeout reconciliation
      const anchorSnap = extractDevelopSnapshot(anchorMeta);
      for (const [bIdx, batchIds] of chunkArray(effectiveIds, options.copyBatchSize).entries()) {
        const batchKey = `${groupId}:copy:${bIdx}`;
        const beforeSnaps = {};
        for (const rec of activeTargets) {
          if (batchIds.includes(rec.effective_id)) beforeSnaps[rec.effective_id] = rec.before;
        }
        journal.upsertBatch(batchKey, {
          kind: "copy_develop_settings",
          group_id: groupId,
          status: "in_flight",
          source_id: anchorIdentity.resolved_id,
          target_ids: batchIds,
          whitelist,
          anchor_snapshot: anchorSnap,
          before_snapshots: beforeSnaps,
        });

        let copyRes;
        try {
          copyRes = await session.call("copy_develop_settings", {
            source_id: anchorIdentity.resolved_id,
            target_ids: batchIds,
            settings: whitelist,
            dry_run: false,
          });
        } catch (err) {
          if (err.classification?.reconcileRequired) {
            journal.upsertBatch(batchKey, { status: "timed_out", error: err.message });
            const actions = await reconcileTimedOutJournal(session, journal);
            hadTimeoutReconciled = true;
            const recPath = path.join(outDir, "reconcile_report.json");
            fs.writeFileSync(recPath, JSON.stringify({ trigger_error: err.message, actions }, null, 2), "utf8");
            return { exitCode: 3, reportPath: recPath, report: { status: "timeout_reconciled", error: err.message, actions } };
          }
          journal.upsertBatch(batchKey, { status: "failed", error: err.message });
          throw err;
        }
        journal.upsertBatch(batchKey, { status: "completed", result: copyRes.parsed ?? {} });
      }

      // 6. Read back real AFTER Exposure / Temp / Tint & check Crop preserved
      const { photos: afterMetas } = await fetchPhotoMetadataBatched(session, effectiveIds, {
        sections: ["developSettings"],
        batchSize: MAX_METADATA_BATCH,
      });
      const afterIndex = buildCatalogIndex(afterMetas);

      for (const rec of activeTargets) {
        const ameta = afterIndex.byId.get(rec.effective_id);
        if (!ameta) {
          rec.status = "failed_after_readback_missing";
          rec.errors.push("Target missing during post-sync metadata readback.");
          hadFailure = true;
          continue;
        }
        rec.after = extractDevelopSnapshot(ameta);
        rec.crop_preserved = cropEqual(rec.before?.crop, rec.after?.crop);
        const expOk =
          !whitelist.includes("Exposure2012") ||
          (anchorSnap.exposure === null && rec.after.exposure === null) ||
          compareValuesNear(rec.after.exposure, anchorSnap.exposure, 0.01);
        const tempOk =
          !whitelist.includes("Temperature") ||
          (anchorSnap.temperature === null && rec.after.temperature === null) ||
          compareValuesNear(rec.after.temperature, anchorSnap.temperature, 1);
        const tintOk =
          !whitelist.includes("Tint") ||
          (anchorSnap.tint === null && rec.after.tint === null) ||
          compareValuesNear(rec.after.tint, anchorSnap.tint, 1);
        rec.sync_readback_verified = rec.crop_preserved && expOk && tempOk && tintOk;
        if (!rec.crop_preserved) {
          rec.errors.push("Crop settings changed unexpectedly despite non-crop whitelist.");
        }
        if (!expOk || !tempOk || !tintOk) {
          rec.errors.push(
            `Readback mismatch vs anchor: exposure=${rec.after.exposure}/${anchorSnap.exposure}, temperature=${rec.after.temperature}/${anchorSnap.temperature}, tint=${rec.after.tint}/${anchorSnap.tint}`
          );
        }
        rec.status = rec.sync_readback_verified ? "synced_verified" : "synced_mismatch";
        if (!rec.sync_readback_verified) hadFailure = true;
      }

      // 7. Capture AFTER previews
      const afterPrev = await capturePreviewsToDir(
        session,
        effectiveIds,
        afterPreviewDir,
        { size: options.previewSize, batchSize: MAX_PREVIEW_BATCH }
      );
      for (const rec of activeTargets) {
        rec.previews.after = afterPrev.savedById[rec.effective_id] ?? { error: afterPrev.failedById[rec.effective_id] ?? "missing" };
      }

      // 8. Native export_photos (sequential per group into isolated clean directory)
      let exportSummary = null;
      if (group.export && group.export.enabled !== false && group.export.destination_dir) {
        const exportDest = path.resolve(group.export.destination_dir, groupId);
        fs.mkdirSync(exportDest, { recursive: true });
        let exportQueue = [...effectiveIds];
        let exportRound = 0;
        const exportedFilesAll = [];
        const batchResults = [];

        while (exportQueue.length > 0 && exportRound < options.maxExportRounds) {
          exportRound += 1;
          const batchKey = `${groupId}:export:${exportRound}`;
          const beforeFiles = snapshotFiles(exportDest);
          const beforePlain = Object.fromEntries(beforeFiles.entries());

          journal.upsertBatch(batchKey, {
            kind: "export_photos",
            group_id: groupId,
            status: "in_flight",
            target_ids: exportQueue,
            destination_dir: exportDest,
            files_before: beforePlain,
          });

          const exportArgs = {
            photo_ids: exportQueue,
            destination: exportDest,
            on_existing: group.export.on_existing ?? "rename",
            ...(group.export.export_preset ? { export_preset: group.export.export_preset } : {}),
            ...(group.export.format ? { format: group.export.format } : {}),
            ...(group.export.quality !== undefined ? { quality: group.export.quality } : {}),
            ...(group.export.width !== undefined ? { width: group.export.width } : {}),
            ...(group.export.height !== undefined ? { height: group.export.height } : {}),
          };

          let expRes;
          try {
            expRes = await session.call("export_photos", exportArgs);
          } catch (err) {
            if (err.classification?.reconcileRequired) {
              journal.upsertBatch(batchKey, { status: "timed_out", error: err.message });
              const actions = await reconcileTimedOutJournal(session, journal);
              hadTimeoutReconciled = true;
              const recPath = path.join(outDir, "reconcile_report.json");
              fs.writeFileSync(recPath, JSON.stringify({ trigger_error: err.message, actions }, null, 2), "utf8");
              return { exitCode: 3, reportPath: recPath, report: { status: "timeout_reconciled", error: err.message, actions } };
            }
            journal.upsertBatch(batchKey, { status: "failed", error: err.message });
            throw err;
          }

          const afterFiles = snapshotFiles(exportDest);
          const newFiles = diffNewFiles(beforeFiles, afterFiles);
          exportedFilesAll.push(...newFiles);
          const expData = expRes.parsed ?? {};
          batchResults.push({ round: exportRound, ...expData, newly_written_files: newFiles });
          journal.upsertBatch(batchKey, { status: "completed", result: expData, newly_written_files: newFiles });

          if (expData.complete === false && Array.isArray(expData.remaining_ids) && expData.remaining_ids.length > 0) {
            exportQueue = expData.remaining_ids.map(String);
          } else {
            exportQueue = [];
          }
          if (Array.isArray(expData.failed) && expData.failed.length > 0) {
            hadFailure = true;
          }
        }

        const remainingFailed = exportQueue.length > 0;
        if (remainingFailed) hadFailure = true;
        exportSummary = {
          destination_dir: exportDest,
          rounds: batchResults,
          total_new_files: exportedFilesAll.length,
          files: exportedFilesAll,
          incomplete_remaining_ids: exportQueue,
        };
        for (const rec of activeTargets) {
          rec.export_info = { destination_dir: exportDest, batch_total_files: exportedFilesAll.length };
          if (rec.status === "synced_verified" && !remainingFailed) {
            rec.status = "verified_and_exported";
          } else if (remainingFailed) {
            rec.status = "synced_export_incomplete";
          }
        }
      }

      for (const bad of failedPreflightTargets) allPhotoStatuses.push({ group_id: groupId, ...bad });
      for (const rec of targetRecords) {
        journal.upsertPhoto(`${groupId}:${rec.effective_id}`, rec);
        allPhotoStatuses.push(rec);
      }

      groupReports.push({
        group_id: groupId,
        status: targetRecords.every((r) => r.status === "verified_and_exported" || r.status === "synced_verified") && failedPreflightTargets.length === 0
          ? "completed"
          : "completed_with_issues",
        anchor: {
          id: anchorIdentity.resolved_id,
          path: anchorIdentity.resolved_path,
          snapshot: anchorSnap,
          before_preview: beforePrev.savedById[anchorIdentity.resolved_id] ?? null,
        },
        whitelist,
        dry_run: dryRunData,
        export: exportSummary,
        failed_preflight_targets: failedPreflightTargets,
      });
    }

    const report = {
      schema: "lightroom-batch-sync-report/v1",
      generated_at: new Date().toISOString(),
      dry_run_only: options.dryRunOnly,
      server_json: session.serverJsonPath,
      groups: groupReports,
      photo_statuses: allPhotoStatuses,
      summary: {
        total_photos: allPhotoStatuses.length,
        by_status: allPhotoStatuses.reduce((acc, p) => {
          acc[p.status] = (acc[p.status] ?? 0) + 1;
          return acc;
        }, {}),
      },
    };
    const reportPath = path.join(outDir, "sync_report.json");
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
    const exitCode = hadTimeoutReconciled ? 3 : hadFailure ? 2 : 0;
    return { exitCode, reportPath, report };
  } finally {
    await session.close();
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.url.replace("file:///", "").replace(/\//g, "\\"));
if (process.argv[1] && path.basename(process.argv[1]) === "batch_sync.mjs") {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.input || !opts.outDir) {
    console.log(usageText());
    process.exit(opts.help ? 0 : 1);
  }
  runBatchSync(opts)
    .then(({ exitCode, reportPath, report }) => {
      console.log(JSON.stringify({ exitCode, reportPath, summary: report.summary ?? report.status }, null, 2));
      process.exit(exitCode);
    })
    .catch((err) => {
      console.error(`[batch_sync] FAILED (${err.classification?.kind ?? "error"}): ${err.message}`);
      process.exit(1);
    });
}
