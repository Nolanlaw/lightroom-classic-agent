import fs from "node:fs";
import path from "node:path";
import {
  extractDevelopSnapshot,
  validateDevelopSettingsObject,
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

const SDK_TO_METADATA_CAMEL = {
  Exposure2012: "exposure",
  Temperature: "temperature",
  Tint: "tint",
  Contrast2012: "contrast",
  Highlights2012: "highlights",
  Shadows2012: "shadows",
  Whites2012: "whites",
  Blacks2012: "blacks",
};

const PICK_INT_TO_FLAG = new Map([
  [1, "pick"],
  [-1, "reject"],
  [0, "none"],
]);

function parseArgs(argv) {
  const opts = {
    input: null,
    outDir: null,
    serverJson: DEFAULT_SERVER_JSON,
    mode: "both", // delta_develop | flags_reconcile | both
    conflictPolicy: "audit_only", // audit_only | fill_unset_only | skip_divergences | overwrite_all
    reconcile: false,
    previewSize: 512,
    timeoutMs: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--input") opts.input = argv[++i];
    else if (a === "--out") opts.outDir = argv[++i];
    else if (a === "--server-json") opts.serverJson = argv[++i];
    else if (a === "--mode") opts.mode = argv[++i];
    else if (a === "--conflict-policy") opts.conflictPolicy = argv[++i];
    else if (a === "--reconcile") opts.reconcile = true;
    else if (a === "--preview-size") opts.previewSize = Number(argv[++i]);
    else if (a === "--timeout-ms") opts.timeoutMs = Number(argv[++i]);
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`Unknown CLI argument: ${a}`);
  }
  return opts;
}

function readMetadataSlider(meta, sdkKey) {
  const camel = SDK_TO_METADATA_CAMEL[sdkKey];
  if (camel && meta?.developSettings && meta.developSettings[camel] !== undefined) {
    return meta.developSettings[camel];
  }
  return meta?.developSettings?.[sdkKey] ?? null;
}

function computeExpectedSettings(meta, item) {
  const targetSettings = {};
  const comparisons = {};

  if (item.delta && typeof item.delta === "object") {
    validateDevelopSettingsObject(item.delta);
    for (const [sdkKey, deltaVal] of Object.entries(item.delta)) {
      if (typeof deltaVal !== "number") {
        throw new Error(`Delta value for ${sdkKey} must be a number.`);
      }
      const beforeVal = readMetadataSlider(meta, sdkKey);
      const baseNum = typeof beforeVal === "number" ? beforeVal : 0;
      const nextVal = Math.round((baseNum + deltaVal) * 1000) / 1000;
      targetSettings[sdkKey] = nextVal;
      comparisons[sdkKey] = { before: beforeVal, delta: deltaVal, expected: nextVal };
    }
  }
  if (item.absolute_overrides && typeof item.absolute_overrides === "object") {
    validateDevelopSettingsObject(item.absolute_overrides);
    for (const [sdkKey, absVal] of Object.entries(item.absolute_overrides)) {
      const beforeVal = readMetadataSlider(meta, sdkKey);
      targetSettings[sdkKey] = absVal;
      comparisons[sdkKey] = { before: beforeVal, override: absVal, expected: absVal };
    }
  }
  validateDevelopSettingsObject(targetSettings);
  return { targetSettings, comparisons };
}

function nearEqual(a, b, sdkKey) {
  if (typeof a !== "number" || typeof b !== "number") return a === b;
  const tol = sdkKey === "Exposure2012" ? 0.015 : 1.0;
  return Math.abs(a - b) <= tol;
}

function normalizeFlag(rawPickStatus) {
  if (rawPickStatus === undefined || rawPickStatus === null) return "none";
  return PICK_INT_TO_FLAG.get(Number(rawPickStatus)) ?? "none";
}

function evaluateMarkDivergence(meta, proposal) {
  const currentRating = meta?.rating ?? 0;
  const currentFlag = normalizeFlag(meta?.pickStatus);
  const hasProposedRating = proposal.proposed_rating !== undefined && proposal.proposed_rating !== null;
  const hasProposedFlag = proposal.proposed_flag !== undefined && proposal.proposed_flag !== null;

  const ratingConflict =
    hasProposedRating &&
    currentRating > 0 &&
    Number(currentRating) !== Number(proposal.proposed_rating);

  const flagConflict =
    hasProposedFlag &&
    currentFlag !== "none" &&
    currentFlag !== proposal.proposed_flag;

  const ratingNeedsFill = hasProposedRating && Number(currentRating) !== Number(proposal.proposed_rating);
  const flagNeedsFill = hasProposedFlag && currentFlag !== proposal.proposed_flag;

  return {
    photo_id: String(meta.id),
    source_path: meta.path ?? null,
    current_rating: currentRating,
    current_flag: currentFlag,
    proposed_rating: hasProposedRating ? proposal.proposed_rating : null,
    proposed_flag: hasProposedFlag ? proposal.proposed_flag : null,
    rating_conflict: ratingConflict,
    flag_conflict: flagConflict,
    has_divergence: ratingConflict || flagConflict,
    needs_update: ratingNeedsFill || flagNeedsFill,
    triage_reason: proposal.triage_reason ?? null,
  };
}

async function reconcileDeltaAndFlagJournal(session, journal) {
  const pending = journal.findTimedOutBatches();
  const actions = [];
  for (const batch of pending) {
    if (batch.kind === "set_develop_settings") {
      const pid = String(batch.photo_id);
      const { photos } = await fetchPhotoMetadataBatched(session, [pid], { sections: ["developSettings"] });
      const meta = photos[0] ?? null;
      const expected = batch.expected_comparisons ?? {};
      const matched = [];
      const mismatched = [];
      for (const [k, info] of Object.entries(expected)) {
        const cur = meta ? readMetadataSlider(meta, k) : null;
        if (nearEqual(cur, info.expected, k)) matched.push(k);
        else mismatched.push({ key: k, expected: info.expected, current: cur });
      }
      journal.upsertBatch(batch.key, {
        status: meta && mismatched.length === 0 ? "reconciled_complete" : "reconciled_partial",
        reconciled_at: new Date().toISOString(),
        matched,
        mismatched,
      });
      actions.push({ batchKey: batch.key, kind: batch.kind, photo_id: pid, matched, mismatched });
    } else if (batch.kind === "set_rating_and_flag") {
      const { photos } = await fetchPhotoMetadataBatched(session, batch.photo_ids ?? [], { sections: [] });
      const byId = new Map(photos.map((p) => [String(p.id), p]));
      const reconciled = (batch.photo_ids ?? []).map((id) => {
        const m = byId.get(String(id));
        const curFlag = normalizeFlag(m?.pickStatus);
        const curRating = m?.rating ?? 0;
        const okFlag = batch.flag === undefined || curFlag === batch.flag;
        const okRating = batch.rating === undefined || Number(curRating) === Number(batch.rating);
        return { photo_id: String(id), applied: Boolean(m && okFlag && okRating), current_rating: curRating, current_flag: curFlag };
      });
      journal.upsertBatch(batch.key, {
        status: reconciled.every((r) => r.applied) ? "reconciled_complete" : "reconciled_partial",
        reconciled_at: new Date().toISOString(),
        reconciled,
      });
      actions.push({ batchKey: batch.key, kind: batch.kind, reconciled });
    }
  }
  return actions;
}

export async function runDeltaAndFlags(options) {
  const manifestPath = path.resolve(options.input);
  const outDir = path.resolve(options.outDir);
  fs.mkdirSync(outDir, { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  const journal = new StateJournal(path.join(outDir, "delta_flags_journal.json"), {
    workflow: "delta_and_flags",
    manifest_path: manifestPath,
  });

  const session = new LightroomMcpSession({
    serverJsonPath: options.serverJson,
    timeoutOverrideMs: options.timeoutMs,
    transportFactory: options.transportFactory,
  });

  try {
    await session.connect();

    if (options.reconcile) {
      const actions = await reconcileDeltaAndFlagJournal(session, journal);
      const outPath = path.join(outDir, "delta_flags_reconcile.json");
      const rep = { mode: "reconcile", reconciled_at: new Date().toISOString(), actions };
      fs.writeFileSync(outPath, JSON.stringify(rep, null, 2), "utf8");
      return { exitCode: 0, reportPath: outPath, report: rep };
    }

    const deltaItems = options.mode === "flags_reconcile" ? [] : manifest.delta_adjustments ?? [];
    const flagItems = options.mode === "delta_develop" ? [] : manifest.flag_proposals ?? [];
    let hadMismatchOrTimeout = false;

    // 1. Incremental develop adjustments + readback verification
    const deltaResults = [];
    if (deltaItems.length > 0) {
      const queryIds = deltaItems.map((d) => String(d.photo_id ?? d.source_path));
      const { photos: beforeList } = await fetchPhotoMetadataBatched(session, queryIds, {
        sections: ["developSettings"],
      });
      const beforeById = new Map(beforeList.map((p) => [String(p.id), p]));

      const previewIds = deltaItems.filter((d) => d.capture_previews).map((d) => String(d.photo_id));
      let beforePreviews = { savedById: {} };
      if (previewIds.length > 0) {
        beforePreviews = await capturePreviewsToDir(
          session,
          previewIds,
          path.join(outDir, "delta_previews", "before"),
          { size: options.previewSize }
        );
      }

      for (const [idx, item] of deltaItems.entries()) {
        const pid = String(item.photo_id);
        const beforeMeta = beforeById.get(pid);
        if (!beforeMeta) {
          hadMismatchOrTimeout = true;
          deltaResults.push({ photo_id: pid, status: "missing_in_catalog" });
          continue;
        }
        const idCheck = verifyCatalogIdentity(item, beforeMeta);
        if (!idCheck.ok) {
          hadMismatchOrTimeout = true;
          deltaResults.push({ photo_id: pid, status: "id_path_mismatch", problems: idCheck.problems });
          continue;
        }

        const { targetSettings, comparisons } = computeExpectedSettings(beforeMeta, item);
        const batchKey = `delta:${idx}:${pid}`;
        journal.upsertBatch(batchKey, {
          kind: "set_develop_settings",
          status: "in_flight",
          photo_id: pid,
          settings: targetSettings,
          expected_comparisons: comparisons,
        });

        try {
          await session.call("set_develop_settings", {
            photo_id: pid,
            settings: targetSettings,
          });
          journal.upsertBatch(batchKey, { status: "completed" });
        } catch (err) {
          if (err.classification?.reconcileRequired) {
            journal.upsertBatch(batchKey, { status: "timed_out", error: err.message });
            const actions = await reconcileDeltaAndFlagJournal(session, journal);
            const recPath = path.join(outDir, "delta_flags_reconcile.json");
            fs.writeFileSync(recPath, JSON.stringify({ trigger_error: err.message, actions }, null, 2), "utf8");
            return { exitCode: 3, reportPath: recPath, report: { status: "timeout_reconciled", actions } };
          }
          journal.upsertBatch(batchKey, { status: "failed", error: err.message });
          throw err;
        }

        // Readback single/batch verification
        const { photos: afterList } = await fetchPhotoMetadataBatched(session, [pid], { sections: ["developSettings"] });
        const afterMeta = afterList[0] ?? null;
        const fieldChecks = {};
        let allMatched = Boolean(afterMeta);
        for (const [sdkKey, info] of Object.entries(comparisons)) {
          const actual = afterMeta ? readMetadataSlider(afterMeta, sdkKey) : null;
          const ok = nearEqual(actual, info.expected, sdkKey);
          if (!ok) allMatched = false;
          fieldChecks[sdkKey] = { ...info, actual, matched: ok };
        }
        if (!allMatched) hadMismatchOrTimeout = true;
        deltaResults.push({
          photo_id: pid,
          source_path: beforeMeta.path ?? null,
          status: allMatched ? "delta_verified" : "delta_readback_mismatch",
          before_snapshot: extractDevelopSnapshot(beforeMeta),
          after_snapshot: afterMeta ? extractDevelopSnapshot(afterMeta) : null,
          before_preview: beforePreviews.savedById[pid] ?? null,
          field_checks: fieldChecks,
        });
      }

      if (previewIds.length > 0) {
        const afterPreviews = await capturePreviewsToDir(
          session,
          previewIds,
          path.join(outDir, "delta_previews", "after"),
          { size: options.previewSize }
        );
        for (const row of deltaResults) {
          if (afterPreviews.savedById[row.photo_id]) {
            row.after_preview = afterPreviews.savedById[row.photo_id];
          }
        }
      }
    }

    // 2. Rating & flag divergence check + optional non-clobbering write
    const flagAudits = [];
    const writeGroups = new Map();
    if (flagItems.length > 0) {
      const flagIds = flagItems.map((f) => String(f.photo_id));
      const { photos: curPhotos } = await fetchPhotoMetadataBatched(session, flagIds, { sections: [] });
      const curById = new Map(curPhotos.map((p) => [String(p.id), p]));

      for (const prop of flagItems) {
        const pid = String(prop.photo_id);
        const meta = curById.get(pid);
        if (!meta) {
          hadMismatchOrTimeout = true;
          flagAudits.push({ photo_id: pid, status: "missing_in_catalog" });
          continue;
        }
        const idCheck = verifyCatalogIdentity(prop, meta);
        if (!idCheck.ok) {
          hadMismatchOrTimeout = true;
          flagAudits.push({ photo_id: pid, status: "id_path_mismatch", problems: idCheck.problems });
          continue;
        }

        const evalRow = evaluateMarkDivergence(meta, prop);
        let action = "audit_only";
        if (options.conflictPolicy === "audit_only") {
          action = "audit_only";
        } else if (evalRow.has_divergence && (options.conflictPolicy === "skip_divergences" || options.conflictPolicy === "fill_unset_only")) {
          action = "skipped_due_to_divergence";
        } else if (options.conflictPolicy === "fill_unset_only" && (evalRow.current_rating > 0 || evalRow.current_flag !== "none")) {
          action = "skipped_already_marked";
        } else if (evalRow.needs_update) {
          action = "queued_for_write";
          const tupleKey = `${prop.proposed_rating ?? ""}|${prop.proposed_flag ?? ""}`;
          if (!writeGroups.has(tupleKey)) {
            writeGroups.set(tupleKey, {
              rating: prop.proposed_rating,
              flag: prop.proposed_flag,
              photo_ids: [],
            });
          }
          writeGroups.get(tupleKey).photo_ids.push(pid);
        } else {
          action = "already_matches";
        }
        flagAudits.push({ ...evalRow, action });
      }

      if (writeGroups.size > 0) {
        for (const [tKey, grp] of writeGroups.entries()) {
          for (const [bIdx, idBatch] of chunkArray(grp.photo_ids, 100).entries()) {
            const batchKey = `flags:${tKey}:${bIdx}`;
            const args = {
              photo_ids: idBatch,
              ...(grp.rating !== undefined && grp.rating !== null ? { rating: grp.rating } : {}),
              ...(grp.flag !== undefined && grp.flag !== null ? { flag: grp.flag } : {}),
            };
            journal.upsertBatch(batchKey, { kind: "set_rating_and_flag", status: "in_flight", ...args });
            try {
              await session.call("set_rating_and_flag", args);
              journal.upsertBatch(batchKey, { status: "completed" });
            } catch (err) {
              if (err.classification?.reconcileRequired) {
                journal.upsertBatch(batchKey, { status: "timed_out", error: err.message });
                const actions = await reconcileDeltaAndFlagJournal(session, journal);
                const recPath = path.join(outDir, "delta_flags_reconcile.json");
                fs.writeFileSync(recPath, JSON.stringify({ trigger_error: err.message, actions }, null, 2), "utf8");
                return { exitCode: 3, reportPath: recPath, report: { status: "timeout_reconciled", actions } };
              }
              throw err;
            }
          }
        }

        // Read back final rating / pickStatus after writes
        const writtenIds = flagAudits.filter((a) => a.action === "queued_for_write").map((a) => a.photo_id);
        const { photos: postList } = await fetchPhotoMetadataBatched(session, writtenIds, { sections: [] });
        const postById = new Map(postList.map((p) => [String(p.id), p]));
        for (const row of flagAudits) {
          if (row.action === "queued_for_write") {
            const pm = postById.get(row.photo_id);
            row.after_rating = pm?.rating ?? null;
            row.after_flag = pm ? normalizeFlag(pm.pickStatus) : null;
            row.action = pm ? "written_and_verified" : "written_readback_missing";
          }
        }
      }
    }

    const divergences = flagAudits.filter((a) => a.has_divergence);
    const report = {
      schema: "lightroom-delta-flags-report/v1",
      generated_at: new Date().toISOString(),
      mode: options.mode,
      conflict_policy: options.conflictPolicy,
      delta_adjustments: deltaResults,
      flag_audit: flagAudits,
      mark_divergences: divergences,
      summary: {
        delta_total: deltaResults.length,
        delta_verified: deltaResults.filter((r) => r.status === "delta_verified").length,
        flag_total: flagAudits.length,
        divergence_count: divergences.length,
      },
    };
    const reportPath = path.join(outDir, "delta_flags_report.json");
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
    return { exitCode: hadMismatchOrTimeout ? 2 : 0, reportPath, report };
  } finally {
    await session.close();
  }
}

if (process.argv[1] && path.basename(process.argv[1]) === "delta_and_flags.mjs") {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.input || !opts.outDir) {
    console.log(
      "Usage: node src/delta_and_flags.mjs --input <manifest.json> --out <dir> [--mode both|delta_develop|flags_reconcile] [--conflict-policy audit_only|fill_unset_only|skip_divergences|overwrite_all] [--reconcile]"
    );
    process.exit(opts.help ? 0 : 1);
  }
  runDeltaAndFlags(opts)
    .then(({ exitCode, reportPath, report }) => {
      console.log(JSON.stringify({ exitCode, reportPath, summary: report.summary ?? report.mode }, null, 2));
      process.exit(exitCode);
    })
    .catch((err) => {
      console.error(`[delta_and_flags] FAILED: ${err.message}`);
      process.exit(1);
    });
}
