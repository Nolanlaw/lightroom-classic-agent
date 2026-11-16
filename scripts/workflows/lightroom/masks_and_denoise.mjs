import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_SERVER_JSON,
  LightroomMcpSession,
  chunkArray,
} from "./mcp_client.mjs";
import { StateJournal } from "./state_journal.mjs";

const LRC_15_0_LOCAL_MASK_TYPES = new Set(["subject", "sky", "background"]);
const LRC_15_6_ONLY_MASK_TYPES = new Set(["people", "landscape"]);

function parseArgs(argv) {
  const opts = {
    action: "inspect-capabilities", // inspect-capabilities | create-local-masks | apply-denoise | preset-ai-masks
    input: null,
    outDir: null,
    serverJson: DEFAULT_SERVER_JSON,
    toolsets: null,
    timeoutMs: null,
    maxDenoiseRounds: 8,
    allowExperimental156: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--action") opts.action = argv[++i];
    else if (a === "--input") opts.input = argv[++i];
    else if (a === "--out") opts.outDir = argv[++i];
    else if (a === "--server-json") opts.serverJson = argv[++i];
    else if (a === "--toolsets") opts.toolsets = argv[++i];
    else if (a === "--timeout-ms") opts.timeoutMs = Number(argv[++i]);
    else if (a === "--max-denoise-rounds") opts.maxDenoiseRounds = Math.max(1, Number(argv[++i]));
    else if (a === "--allow-15-6-experimental") opts.allowExperimental156 = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`Unknown CLI argument: ${a}`);
  }
  return opts;
}

export function buildCapabilityReport(toolNames, configuredToolsets) {
  const has = (name) => toolNames.includes(name);
  return {
    schema: "lightroom-v0.27.0-lrc15.0-capabilities/v1",
    configured_toolsets: configuredToolsets,
    enabled_tools_count: toolNames.length,
    server_edit_default_note:
      "runtime/lightroom/server-edit.json sets LIGHTROOM_MCP_TOOLSETS=develop, which omits the masks toolset. Pass --toolsets develop,masks in-process when invoking mask tools.",
    lrc_15_0_matrix: {
      create_mask_subject_sky_background: {
        tool_enabled_in_session: has("create_mask"),
        lrc_15_0_supported: true,
        minimal_params: { photo_id: "<id_or_path>", type: "subject | sky | background", adjustments: { exposure: 0.3 } },
        timeout_ms: 300_000,
        modal_risk: 'Detection failure can open blocking "No sky/subject detected" dialog in Develop until OK is clicked; reconcile via list_masks before retry.',
      },
      create_mask_people_landscape: {
        tool_enabled_in_session: has("create_mask"),
        lrc_15_0_supported: false,
        required_host: "Lightroom Classic 15.6 + Process Version 15.4 (GuardedMaskWrite.preflight)",
      },
      create_mask_batch: {
        tool_enabled_in_session: has("create_mask_batch"),
        lrc_15_0_supported: false,
        required_host: "Lightroom Classic 15.6 + Process Version 15.4 (GuardedMaskWrite.preflight & .apply)",
      },
      apply_denoise: {
        tool_enabled_in_session: has("apply_denoise"),
        lrc_15_0_supported: true,
        minimal_params: { photo_ids: ["<raw_id_or_path>"], amount: 50, restore_selection: false },
        timeout_ms: 300_000,
        lua_budget_seconds: 240,
        async_note: "Activity Center finishes heavy denoising asynchronously; same amount skips cleanly, and incomplete calls return remaining_ids.",
      },
      copy_existing_masks_and_recompute: {
        via_copy_develop_settings_omitting_settings: {
          lrc_15_0_supported: false,
          reason: "GuardedMaskWrite.preflight rejects LrC 15.0 when source MaskGroupBasedCorrections is non-empty (requires 15.6 / PV 15.4).",
        },
        via_apply_develop_preset_with_ai_masks: {
          tool_enabled_in_session: has("apply_develop_preset"),
          lrc_15_0_supported: true,
          minimal_params: { photo_ids: ["<id_or_path>"], preset_name: "<existing_preset_with_ai_masks>", dry_run: true },
          recompute_api: "photo:updateAISettings() -> returns ai_updated & ai_update_failed",
          modal_risk: 'Failed AI recompute leaves stale AI masks that can trigger "AI Updates" dialog during export_photos.',
        },
      },
      other_mask_tools_no_15_6_guard: {
        tools: ["list_masks", "get_mask", "set_mask_adjustments", "invert_mask", "combine_mask", "set_mask_curves", "edit_mask_point_colors", "delete_masks"],
        enabled_in_session: has("list_masks"),
        lrc_15_0_supported: true,
      },
    },
  };
}

export async function runMasksAndDenoise(options) {
  const outDir = path.resolve(options.outDir ?? "./lightroom_masks_denoise_out");
  fs.mkdirSync(outDir, { recursive: true });
  const manifest = options.input ? JSON.parse(fs.readFileSync(path.resolve(options.input), "utf8")) : {};

  const session = new LightroomMcpSession({
    serverJsonPath: options.serverJson,
    toolsetsOverride: options.toolsets,
    timeoutOverrideMs: options.timeoutMs,
    transportFactory: options.transportFactory,
  });

  try {
    await session.connect();
    const capReport = buildCapabilityReport(session.listToolNames(), session.configuredToolsets);

    if (options.action === "inspect-capabilities") {
      const reportPath = path.join(outDir, "capabilities_report.json");
      fs.writeFileSync(reportPath, JSON.stringify(capReport, null, 2), "utf8");
      return { exitCode: 0, reportPath, report: capReport };
    }

    const journal = new StateJournal(path.join(outDir, "masks_denoise_journal.json"), {
      workflow: `masks_and_denoise:${options.action}`,
      toolsets: session.configuredToolsets,
    });

    if (options.action === "create-local-masks") {
      if (!session.hasTool("create_mask")) {
        const report = {
          status: "toolset_missing_masks",
          error: 'create_mask is disabled under current LIGHTROOM_MCP_TOOLSETS. Re-run with "--toolsets develop,masks" without editing server-edit.json.',
          capabilities: capReport,
        };
        const reportPath = path.join(outDir, "masks_report.json");
        fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
        return { exitCode: 1, reportPath, report };
      }

      const items = manifest.local_masks ?? [];
      const results = [];
      let hadFailure = false;

      for (const [idx, item] of items.entries()) {
        const pid = String(item.photo_id);
        const maskType = String(item.type ?? "");
        if (LRC_15_6_ONLY_MASK_TYPES.has(maskType) && !options.allowExperimental156) {
          hadFailure = true;
          results.push({
            photo_id: pid,
            type: maskType,
            status: "blocked_lrc_15_6_boundary",
            error: `create_mask(type="${maskType}") invokes HandlerAiMasks -> GuardedMaskWrite.preflight (LrC 15.6 + Process Version 15.4 only; fails on 15.0).`,
          });
          continue;
        }
        if (!LRC_15_0_LOCAL_MASK_TYPES.has(maskType) && !options.allowExperimental156) {
          hadFailure = true;
          results.push({ photo_id: pid, type: maskType, status: "unsupported_mask_type" });
          continue;
        }

        let beforeMaskIds = [];
        try {
          const listRes = await session.call("list_masks", { photo_id: pid });
          beforeMaskIds = (listRes.parsed?.masks ?? []).map((m) => String(m.mask_id ?? m.ID ?? m.id));
        } catch {
          beforeMaskIds = [];
        }

        const args = {
          photo_id: pid,
          type: maskType,
          ...(item.adjustments ? { adjustments: item.adjustments } : {}),
        };
        journal.upsertBatch(`mask:${idx}:${pid}:${maskType}`, {
          kind: "create_mask",
          status: "in_flight",
          photo_id: pid,
          before_mask_ids: beforeMaskIds,
          args,
        });

        try {
          const res = await session.call("create_mask", args);
          const parsed = res.parsed ?? {};
          journal.upsertBatch(`mask:${idx}:${pid}:${maskType}`, { status: "completed", result: parsed });
          results.push({
            photo_id: pid,
            type: maskType,
            status: "created",
            mask_id: parsed.mask_id ?? null,
            result: parsed,
          });
        } catch (err) {
          hadFailure = true;
          let reconciledMasks = null;
          try {
            const afterList = await session.call("list_masks", { photo_id: pid });
            const afterIds = (afterList.parsed?.masks ?? []).map((m) => String(m.mask_id ?? m.ID ?? m.id));
            reconciledMasks = afterIds.filter((id) => !beforeMaskIds.includes(id));
          } catch {
            reconciledMasks = null;
          }
          journal.upsertBatch(`mask:${idx}:${pid}:${maskType}`, {
            status: err.classification?.reconcileRequired ? "timed_out" : "failed",
            error: err.message,
            newly_observed_mask_ids: reconciledMasks,
          });
          results.push({
            photo_id: pid,
            type: maskType,
            status: err.classification?.kind ?? "failed",
            error: err.message,
            newly_observed_mask_ids: reconciledMasks,
            recovery_hint:
              err.classification?.kind === "lightroom_modal_dialog"
                ? `Click OK on Lightroom's "No ${maskType} detected" alert in Develop before continuing or calling delete_masks.`
                : "Reconcile via list_masks before retrying to avoid duplicate masks.",
          });
        }
      }

      const report = { schema: "lightroom-local-masks-report/v1", results };
      const reportPath = path.join(outDir, "masks_report.json");
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
      return { exitCode: hadFailure ? 2 : 0, reportPath, report };
    }

    if (options.action === "apply-denoise") {
      const denoiseSpec = manifest.denoise ?? {};
      const photoIds = (denoiseSpec.photo_ids ?? []).map(String);
      const amount = Number(denoiseSpec.amount ?? 50);
      if (photoIds.length === 0 || !Number.isInteger(amount) || amount < 1 || amount > 100) {
        throw new Error("denoise.photo_ids (non-empty) and integer denoise.amount (1..100) are required.");
      }

      const batches = chunkArray(photoIds, 100);
      const allRounds = [];
      const perPhoto = [];
      let hadTimeout = false;
      let hadFailure = false;

      for (const [bIdx, initialBatch] of batches.entries()) {
        let queue = [...initialBatch];
        let round = 0;
        while (queue.length > 0 && round < options.maxDenoiseRounds) {
          round += 1;
          const isLastBatch = bIdx === batches.length - 1;
          const batchKey = `denoise:${bIdx}:r${round}`;
          const args = {
            photo_ids: queue,
            amount,
            restore_selection: isLastBatch,
          };
          journal.upsertBatch(batchKey, { kind: "apply_denoise", status: "in_flight", args });

          try {
            const res = await session.call("apply_denoise", args);
            const data = res.parsed ?? {};
            journal.upsertBatch(batchKey, { status: data.complete === false ? "partial" : "completed", result: data });
            allRounds.push({ batch: bIdx, round, ...data });
            if (Array.isArray(data.results)) perPhoto.push(...data.results);
            if (Number(data.failed ?? 0) > 0) hadFailure = true;

            if (data.complete === false && Array.isArray(data.remaining_ids) && data.remaining_ids.length > 0) {
              queue = data.remaining_ids.map(String);
            } else {
              queue = [];
            }
          } catch (err) {
            const unavailable = String(err.message).includes('apply_denoise needs Lightroom Classic 15 or later');
            if (unavailable) {
              journal.upsertBatch(batchKey, { status: "unsupported_host", error: err.message });
              allRounds.push({ batch: bIdx, round, status: "unsupported_host", error: err.message,
                recovery_hint: "Use native LuminanceSmoothing and ColorNoiseReduction settings on an exact virtual-copy ID." });
              hadFailure = true;
              queue = [];
              break;
            }
            hadTimeout = true;
            journal.upsertBatch(batchKey, { status: "timed_out", error: err.message });
            allRounds.push({
              batch: bIdx,
              round,
              status: "timed_out",
              error: err.message,
              recovery_hint:
                "Wait for Lightroom Activity Center queue to settle; apply_denoise skips already-applied same-amount items on retry, so reconcile remaining items carefully.",
            });
            break;
          }
        }
        if (queue.length > 0) hadFailure = true;
      }

      const report = {
        schema: "lightroom-apply-denoise-report/v1",
        amount,
        rounds: allRounds,
        results: perPhoto,
      };
      const reportPath = path.join(outDir, "denoise_report.json");
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
      return { exitCode: hadTimeout ? 3 : hadFailure ? 2 : 0, reportPath, report };
    }

    if (options.action === "preset-ai-masks") {
      const spec = manifest.preset_ai_masks ?? {};
      const photoIds = (spec.photo_ids ?? []).map(String);
      if (photoIds.length === 0 || (!spec.preset_name && !spec.preset_uuid)) {
        throw new Error("preset_ai_masks requires photo_ids and preset_name or preset_uuid.");
      }
      const baseArgs = {
        photo_ids: photoIds,
        ...(spec.preset_uuid ? { preset_uuid: spec.preset_uuid } : { preset_name: spec.preset_name }),
      };

      const dryRes = await session.call("apply_develop_preset", { ...baseArgs, dry_run: true });
      const dryData = dryRes.parsed ?? {};
      if (spec.dry_run_only) {
        const rep = { status: "dry_run_only", dry_run: dryData };
        const rp = path.join(outDir, "preset_ai_masks_report.json");
        fs.writeFileSync(rp, JSON.stringify(rep, null, 2), "utf8");
        return { exitCode: 0, reportPath: rp, report: rep };
      }

      const applyRes = await session.call("apply_develop_preset", { ...baseArgs, dry_run: false });
      const applyData = applyRes.parsed ?? {};
      const aiFailed = Array.isArray(applyData.ai_update_failed) ? applyData.ai_update_failed : [];
      const report = {
        schema: "lightroom-preset-ai-masks-report/v1",
        dry_run: dryData,
        apply_result: applyData,
        export_blocking_warning:
          aiFailed.length > 0
            ? 'ai_update_failed is non-empty: update AI settings manually in Lightroom before calling export_photos, or Lightroom may open the blocking "AI Updates" dialog.'
            : null,
      };
      const reportPath = path.join(outDir, "preset_ai_masks_report.json");
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
      return { exitCode: aiFailed.length > 0 ? 2 : 0, reportPath, report };
    }

    throw new Error(`Unknown action "${options.action}".`);
  } finally {
    await session.close();
  }
}

if (process.argv[1] && path.basename(process.argv[1]) === "masks_and_denoise.mjs") {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      "Usage: node src/masks_and_denoise.mjs --action inspect-capabilities|create-local-masks|apply-denoise|preset-ai-masks [--input manifest.json] --out <dir> [--toolsets develop,masks]"
    );
    process.exit(0);
  }
  runMasksAndDenoise(opts)
    .then(({ exitCode, reportPath }) => {
      console.log(JSON.stringify({ exitCode, reportPath }, null, 2));
      process.exit(exitCode);
    })
    .catch((err) => {
      console.error(`[masks_and_denoise] FAILED: ${err.message}`);
      process.exit(1);
    });
}
