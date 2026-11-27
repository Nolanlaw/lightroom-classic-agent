#!/usr/bin/env node
import { fileURLToPath as releaseFileUrl } from 'node:url';
/**
 * Lightroom Classic Safe Culling & Private AI Metadata Staging Integrator.
 *
 * Consumes lightroom_staging_manifest.json (with capture IDs + Lightroom photo_ids + source_path) and:
 * 1. Verifies live catalog ID + source_path/filename identity via get_photo_metadata (batched <= 100).
 * 2. Optionally creates virtual copies (batched <= 25) so master ratings/flags remain untouched.
 * 3. Stages flags/ratings with strict conflict policy preserving existing human curation.
 * 4. Stages 0-100 AI quality scores + explanations in plugin-private AI metadata (set_ai_metadata).
 * 5. Executes mandatory re-open/post-write readback verification (get_photo_metadata + get_ai_metadata).
 * 6. Persists StateJournal with --reconcile recovery and never moves/deletes originals on disk.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LightroomMcpSession,
  MAX_METADATA_BATCH,
  StateJournal,
  chunkArray,
} from './mcp_session.mjs';

const PICK_TO_FLAG = new Map([
  [1, 'pick'],
  [0, 'none'],
  [-1, 'reject'],
]);

const FLAG_TO_PICK = new Map([
  ['pick', 1],
  ['none', 0],
  ['reject', -1],
]);

function normalizePathForCompare(p) {
  if (!p || typeof p !== 'string') return '';
  return path.normalize(p).replace(/\\/g, '/').toLowerCase();
}

function truncateUtf8(str, maxBytes = 1024) {
  const s = String(str ?? '');
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return s;
  let end = s.length;
  while (end > 0 && Buffer.byteLength(s.slice(0, end), 'utf8') > maxBytes) {
    end -= 1;
  }
  return s.slice(0, end);
}

export function evaluateCurationDecision({
  item,
  liveMeta,
  conflictPolicy = 'fill_unset_only', // audit_only | fill_unset_only | skip_divergences | overwrite_all
  allowReviewWrites = false,
}) {
  const liveRating = Number(liveMeta?.rating ?? 0);
  const livePick = Number(liveMeta?.pickStatus ?? 0);
  const liveFlag = PICK_TO_FLAG.get(livePick) ?? 'none';

  const snapRating = Number(item?.existing_rating ?? 0);
  const snapPick = Number(item?.existing_pick_status ?? 0);
  const divergedSinceTriage = liveRating !== snapRating || livePick !== snapPick;
  const hasHumanCuration = liveRating > 0 || livePick !== 0;

  if (conflictPolicy === 'audit_only') {
    return {
      writeRatingFlag: false,
      reason: 'audit_only',
      targetRating: liveRating,
      targetFlag: liveFlag,
      divergedSinceTriage,
    };
  }

  if (item.human_review_required && !allowReviewWrites) {
    return {
      writeRatingFlag: false,
      reason: 'held_for_human_review',
      targetRating: liveRating,
      targetFlag: liveFlag,
      divergedSinceTriage,
    };
  }

  if (conflictPolicy === 'fill_unset_only' && hasHumanCuration) {
    return {
      writeRatingFlag: false,
      reason: 'preserved_existing_human_curation',
      targetRating: liveRating,
      targetFlag: liveFlag,
      divergedSinceTriage,
    };
  }

  if (conflictPolicy === 'skip_divergences' && (divergedSinceTriage || hasHumanCuration)) {
    return {
      writeRatingFlag: false,
      reason: divergedSinceTriage ? 'skipped_catalog_divergence' : 'preserved_existing_human_curation',
      targetRating: liveRating,
      targetFlag: liveFlag,
      divergedSinceTriage,
    };
  }

  const desiredRating = Math.max(0, Math.min(5, Math.round(Number(item.proposed_rating ?? 0))));
  const desiredFlag = FLAG_TO_PICK.has(item.proposed_flag) ? item.proposed_flag : 'none';
  return {
    writeRatingFlag: desiredRating !== liveRating || desiredFlag !== liveFlag,
    reason: conflictPolicy === 'overwrite_all' ? 'overwrite_approved' : 'staged_from_triage',
    targetRating: desiredRating,
    targetFlag: desiredFlag,
    divergedSinceTriage,
  };
}

export async function runCullIntegration(
  session,
  {
    manifestPath,
    outDir = null,
    conflictPolicy = 'fill_unset_only',
    stageVirtualCopies = false,
    virtualCopyName = 'AI-Cull-Stage',
    stageAiMetadata = true,
    allowMovedPath = false,
    allowReviewWrites = false,
    dryRun = false,
    reconcile = false,
    verifyReadback = true,
    journalPath = null,
  },
) {
  const absManifest = path.resolve(manifestPath);
  const manifest = JSON.parse(await fs.readFile(absManifest, 'utf8'));
  const items = Array.isArray(manifest?.items) ? manifest.items : [];
  if (items.length === 0) {
    throw new Error(`Staging manifest contains no items: ${absManifest}`);
  }

  const resolvedOutDir = path.resolve(outDir || path.dirname(absManifest));
  await fs.mkdir(resolvedOutDir, { recursive: true });
  const journal = new StateJournal(
    journalPath || path.join(resolvedOutDir, 'cull_integration_journal.json'),
    { manifestPath: absManifest, conflictPolicy, stageVirtualCopies, stageAiMetadata },
  );
  await journal.loadOrInit();

  // 1. Preflight catalog ID + path identity verification
  const requestedIds = items.map((it) => it.photo_id);
  const preflight = await session.fetchPhotoMetadataBatched(requestedIds);
  const liveById = new Map(preflight.photos.map((p) => [String(p.id), p]));

  const mismatches = [];
  const verifiedItems = [];
  for (const item of items) {
    const idKey = String(item.photo_id);
    const live = liveById.get(idKey);
    if (!live) {
      mismatches.push({
        capture_id: item.capture_id,
        photo_id: item.photo_id,
        issue: 'missing_catalog_id',
        expected_path: item.source_path,
      });
      continue;
    }
    const expNorm = normalizePathForCompare(item.source_path);
    const liveNorm = normalizePathForCompare(live.path);
    const nameMatches =
      !item.filename || !live.filename || item.filename.toLowerCase() === live.filename.toLowerCase();
    const pathMatches = Boolean(expNorm && liveNorm && expNorm === liveNorm);
    if (!allowMovedPath && (!pathMatches || !nameMatches)) {
      mismatches.push({
        capture_id: item.capture_id,
        photo_id: item.photo_id,
        issue: 'source_path_or_filename_mismatch',
        expected_path: item.source_path,
        actual_path: live.path ?? null,
        expected_filename: item.filename ?? null,
        actual_filename: live.filename ?? null,
      });
      continue;
    }
    verifiedItems.push({ item, live });
  }

  if (mismatches.length > 0) {
    const report = {
      schema: 'lightroom-cull-integration-result/v1',
      status: 'blocked_identity_mismatch',
      dryRun,
      mismatches,
      verifiedCount: verifiedItems.length,
      totalCount: items.length,
    };
    await fs.writeFile(
      path.join(resolvedOutDir, 'cull_integration_report.json'),
      JSON.stringify(report, null, 2),
      'utf8',
    );
    return report;
  }

  // 2. Optional virtual copy isolation before staging
  const effectiveTargetMap = new Map();
  if (stageVirtualCopies && !dryRun && conflictPolicy !== 'audit_only') {
    const needCopy = [];
    for (const { item, live } of verifiedItems) {
      const step = journal.getStep(`vc:${item.capture_id}`);
      if (reconcile && step?.status === 'completed' && step.virtualCopyId) {
        effectiveTargetMap.set(item.capture_id, step.virtualCopyId);
        continue;
      }
      const liveCopyIds = Array.isArray(live?.virtualCopy?.copyIds) ? live.virtualCopy.copyIds : [];
      if (reconcile && step?.status === 'in_progress') {
        const prevSet = new Set((step.priorCopyIds ?? []).map(String));
        const discovered = liveCopyIds.find((cid) => !prevSet.has(String(cid)));
        if (discovered !== undefined) {
          effectiveTargetMap.set(item.capture_id, discovered);
          await journal.setStep(`vc:${item.capture_id}`, {
            status: 'completed',
            sourcePhotoId: item.photo_id,
            virtualCopyId: discovered,
            reconciledFromTimeout: true,
          });
          continue;
        }
      }
      await journal.setStep(`vc:${item.capture_id}`, {
        status: 'in_progress',
        sourcePhotoId: item.photo_id,
        priorCopyIds: liveCopyIds,
      });
      needCopy.push(item.photo_id);
    }
    if (needCopy.length > 0) {
      const vcRes = await session.createVirtualCopiesBatched(needCopy, {
        copyName: virtualCopyName,
      });
      for (const c of vcRes.copies) {
        const matched = verifiedItems.find((v) => String(v.item.photo_id) === String(c.photo_id));
        if (matched) {
          effectiveTargetMap.set(matched.item.capture_id, c.copy_id);
          await journal.setStep(`vc:${matched.item.capture_id}`, {
            status: 'completed',
            sourcePhotoId: matched.item.photo_id,
            virtualCopyId: c.copy_id,
          });
        }
      }
    }
  }
  for (const { item } of verifiedItems) {
    if (!effectiveTargetMap.has(item.capture_id)) {
      effectiveTargetMap.set(item.capture_id, item.photo_id);
    }
  }

  // Refresh metadata on target IDs if virtual copies were created
  let targetMetaMap = liveById;
  if (stageVirtualCopies && !dryRun && conflictPolicy !== 'audit_only') {
    const targetIds = verifiedItems.map(({ item }) => effectiveTargetMap.get(item.capture_id));
    const targetPreflight = await session.fetchPhotoMetadataBatched(targetIds);
    targetMetaMap = new Map(targetPreflight.photos.map((p) => [String(p.id), p]));
  }

  // 3. Plan safe rating/flag & private AI metadata updates
  const plans = verifiedItems.map(({ item }) => {
    const targetId = effectiveTargetMap.get(item.capture_id);
    const liveMeta = targetMetaMap.get(String(targetId)) ?? liveById.get(String(item.photo_id));
    const decision = evaluateCurationDecision({
      item,
      liveMeta,
      conflictPolicy,
      allowReviewWrites,
    });
    const aiScore = Math.max(0, Math.min(100, Math.round(Number(item.proposed_ai_score ?? 0))));
    const aiReason = truncateUtf8(item.proposed_ai_reason || '', 1024);
    return {
      capture_id: item.capture_id,
      source_photo_id: item.photo_id,
      target_photo_id: targetId,
      filename: item.filename,
      decision,
      expectedRating: decision.targetRating,
      expectedFlag: decision.targetFlag,
      expectedPickStatus: FLAG_TO_PICK.get(decision.targetFlag) ?? 0,
      writeAiMetadata: Boolean(stageAiMetadata && conflictPolicy !== 'audit_only'),
      aiScore,
      aiReason,
    };
  });

  if (dryRun || conflictPolicy === 'audit_only') {
    const dryReport = {
      schema: 'lightroom-cull-integration-result/v1',
      status: dryRun ? 'dry_run_complete' : 'audit_only_complete',
      dryRun,
      conflictPolicy,
      originalsMoved: false,
      planned: plans,
    };
    await fs.writeFile(
      path.join(resolvedOutDir, 'cull_integration_report.json'),
      JSON.stringify(dryReport, null, 2),
      'utf8',
    );
    return dryReport;
  }

  // 4. Execute grouped rating & flag writes
  const rfGroups = new Map();
  for (const plan of plans) {
    if (!plan.decision.writeRatingFlag) continue;
    const prevStep = journal.getStep(`rf:${plan.capture_id}`);
    if (reconcile && prevStep?.status === 'completed' && prevStep.verifiedReadback) continue;
    const groupKey = `${plan.expectedRating}:${plan.expectedFlag}`;
    if (!rfGroups.has(groupKey)) {
      rfGroups.set(groupKey, { rating: plan.expectedRating, flag: plan.expectedFlag, plans: [] });
    }
    rfGroups.get(groupKey).plans.push(plan);
  }

  for (const grp of rfGroups.values()) {
    for (const planChunk of chunkArray(grp.plans, MAX_METADATA_BATCH)) {
      const ids = planChunk.map((p) => p.target_photo_id);
      for (const p of planChunk) {
        await journal.setStep(`rf:${p.capture_id}`, {
          status: 'in_progress',
          targetPhotoId: p.target_photo_id,
          expectedRating: grp.rating,
          expectedFlag: grp.flag,
        });
      }
      await session.callTool('set_rating_and_flag', {
        photo_ids: ids,
        rating: grp.rating,
        flag: grp.flag,
      });
      for (const p of planChunk) {
        await journal.setStep(`rf:${p.capture_id}`, {
          status: 'completed',
          targetPhotoId: p.target_photo_id,
          expectedRating: grp.rating,
          expectedFlag: grp.flag,
        });
      }
    }
  }

  // 5. Execute private AI metadata writes (set_ai_metadata preserves keywords/IPTC/XMP)
  for (const plan of plans) {
    if (!plan.writeAiMetadata) continue;
    const prevAi = journal.getStep(`ai:${plan.capture_id}`);
    if (reconcile && prevAi?.status === 'completed' && prevAi.verifiedReadback) continue;
    await journal.setStep(`ai:${plan.capture_id}`, {
      status: 'in_progress',
      targetPhotoId: plan.target_photo_id,
      expectedAiScore: plan.aiScore,
      expectedAiReason: plan.aiReason,
    });
    await session.callTool('set_ai_metadata', {
      photo_ids: [plan.target_photo_id],
      score: plan.aiScore,
      reason: plan.aiReason,
    });
    await journal.setStep(`ai:${plan.capture_id}`, {
      status: 'completed',
      targetPhotoId: plan.target_photo_id,
      expectedAiScore: plan.aiScore,
      expectedAiReason: plan.aiReason,
    });
  }

  // 6. Mandatory post-write / re-open readback verification
  const readbackMismatches = [];
  if (verifyReadback) {
    const verifyIds = plans.map((p) => p.target_photo_id);
    const rbMeta = await session.fetchPhotoMetadataBatched(verifyIds);
    const rbMetaById = new Map(rbMeta.photos.map((p) => [String(p.id), p]));

    let rbAiById = new Map();
    if (stageAiMetadata) {
      const rbAi = await session.fetchAiMetadataBatched(verifyIds);
      rbAiById = new Map(rbAi.photos.map((p) => [String(p.photo_id), p]));
    }

    for (const plan of plans) {
      const liveAfter = rbMetaById.get(String(plan.target_photo_id));
      // Lightroom omits rating and pickStatus when no value is set.
      const actualRating = liveAfter ? Number(liveAfter.rating ?? 0) : null;
      const actualPick = liveAfter ? Number(liveAfter.pickStatus ?? 0) : null;
      const ratingOk = actualRating === plan.expectedRating;
      const pickOk = actualPick === plan.expectedPickStatus;

      let aiOk = true;
      let actualAi = null;
      if (plan.writeAiMetadata) {
        actualAi = rbAiById.get(String(plan.target_photo_id));
        const aScore = actualAi?.score !== undefined ? Number(actualAi.score) : null;
        const aReason = actualAi?.reason ?? null;
        aiOk = aScore === plan.aiScore && aReason === plan.aiReason;
      }

      if (!ratingOk || !pickOk || !aiOk) {
        readbackMismatches.push({
          capture_id: plan.capture_id,
          target_photo_id: plan.target_photo_id,
          expected: {
            rating: plan.expectedRating,
            pickStatus: plan.expectedPickStatus,
            aiScore: plan.writeAiMetadata ? plan.aiScore : undefined,
            aiReason: plan.writeAiMetadata ? plan.aiReason : undefined,
          },
          actual: {
            rating: actualRating,
            pickStatus: actualPick,
            aiScore: actualAi?.score ?? null,
            aiReason: actualAi?.reason ?? null,
          },
        });
      } else {
        await journal.setStep(`rf:${plan.capture_id}`, { verifiedReadback: true });
        if (plan.writeAiMetadata) {
          await journal.setStep(`ai:${plan.capture_id}`, { verifiedReadback: true });
        }
      }
    }
  }

  const report = {
    schema: 'lightroom-cull-integration-result/v1',
    status: readbackMismatches.length === 0 ? 'completed_verified' : 'readback_mismatch',
    dryRun: false,
    conflictPolicy,
    originalsMoved: false,
    counts: {
      totalVerifiedRoster: plans.length,
      ratingFlagUpdated: plans.filter((p) => p.decision.writeRatingFlag).length,
      curationPreservedOrHeld: plans.filter((p) => !p.decision.writeRatingFlag).length,
      aiMetadataStaged: plans.filter((p) => p.writeAiMetadata).length,
      readbackVerifiedCount: plans.length - readbackMismatches.length,
      readbackMismatchCount: readbackMismatches.length,
    },
    readbackMismatches,
    plans,
    journalPath: journal.journalPath,
  };
  await fs.writeFile(
    path.join(resolvedOutDir, 'cull_integration_report.json'),
    JSON.stringify(report, null, 2),
    'utf8',
  );
  return report;
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

function printHelp() {
  console.log(`Usage:
  node lightroom_cull_integrate.mjs --manifest path/to/lightroom_staging_manifest.json [--out-dir ./out] [--conflict-policy fill_unset_only|skip_divergences|audit_only|overwrite_all] [--virtual-copies] [--no-ai-metadata] [--allow-moved-path] [--allow-review-writes] [--dry-run] [--reconcile] [--server-json path]`);
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help || !cli.manifest) {
    printHelp();
    process.exit(cli.help ? 0 : 1);
  }
  const session = new LightroomMcpSession({
    serverJsonPath: cli['server-json'] || releaseFileUrl(new URL('../../../../lightroom-culling.config.example.json', import.meta.url)),
  });
  await session.connect();
  try {
    const result = await runCullIntegration(session, {
      manifestPath: cli.manifest,
      outDir: cli['out-dir'] || null,
      conflictPolicy: cli['conflict-policy'] || 'fill_unset_only',
      stageVirtualCopies: Boolean(cli['virtual-copies']),
      stageAiMetadata: !cli['no-ai-metadata'],
      allowMovedPath: Boolean(cli['allow-moved-path']),
      allowReviewWrites: Boolean(cli['allow-review-writes']),
      dryRun: Boolean(cli['dry-run']),
      reconcile: Boolean(cli.reconcile),
    });
    console.log(JSON.stringify(result, null, 2));
    if (!['completed_verified', 'dry_run_complete', 'audit_only_complete'].includes(result.status)) {
      process.exitCode = 1;
    }
  } finally {
    await session.close();
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
) {
  main().catch((err) => {
    console.error(err?.stack || String(err));
    process.exit(1);
  });
}
