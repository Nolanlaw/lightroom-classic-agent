import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from '../../runtime/photoshop/node_modules/zod/index.js';
import { connectCreativeDaemon, daemonControlSchema, operationKey, runDaemonControl } from './photoshop-pro-tools.mjs';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const workflow = join(root, 'scripts', 'workflows', 'lightroom');
const pathInput = z.string().min(1);
const number = z.number().finite();
const triageOptions = {
  images_dir: 'images-dir', metadata_json: 'metadata-json', manifest: 'manifest',
  yunet_model: 'yunet-model', burst_gap: 'burst-gap', burst_hamming: 'burst-hamming',
  lighting_ev_tol: 'lighting-ev-tol', lighting_hist_sim: 'lighting-hist-sim',
  dup_window: 'dup-window', dup_hamming: 'dup-hamming', min_face_px: 'min-face-px', sharpness_min: 'sharpness-min',
};
const triagePaths = new Set(['images_dir', 'metadata_json', 'manifest', 'yunet_model']);

function python312() {
  if (process.env.PYTHON_BIN) return process.env.PYTHON_BIN;
  if (process.platform !== 'win32') return 'python3.12';
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  return join(localAppData, 'Programs', 'Python', 'Python312', 'python.exe');
}

async function run(command, args, timeout, signal, input) {
  const execution = exec(command, args, {
    cwd: root, windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout, signal,
  });
  if (input !== undefined && execution.child.stdin) {
    // The process exit and structured receipt report early termination.
    execution.child.stdin.on('error', () => {});
    execution.child.stdin.end(input);
  }
  const { stdout } = await execution;
  return JSON.parse(stdout.trim());
}

function runPython(script, args, signal, input) {
  return run(python312(), ['-B', '-X', 'utf8', join(workflow, script), ...args], 360000, signal, input);
}

const fullPath = pathInput.refine(value => isAbsolute(value) && !value.includes('\0'), 'Use an absolute path');
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const hdrFields = {
  source_path: fullPath, raw_path: fullPath.optional(), require_acr: z.boolean().default(false),
  delivery_profile: z.enum(['hdr10-pq', 'hdr-hlg']).optional(), color_contract: z.record(z.string(), z.json()).optional(),
};
const hdrUpdates = z.strictObject({
  'crs:HDREditMode': z.boolean().optional(), 'crs:HDRMaxValue': number.min(0).max(10000).optional(),
  'crs:SDRBrightness': number.min(-100).max(100).optional(), 'crs:SDRContrast': number.min(-100).max(100).optional(),
  'crs:PresetAmount': number.min(0).max(200).optional(), 'crs:Look': z.string().min(1).max(256).optional(),
  'crs:Amount': number.min(0).max(2).optional(),
});
const developAdjustments = z.strictObject({
  Exposure2012: number.min(-5).max(5).optional(),
  ...Object.fromEntries(['Contrast2012', 'Highlights2012', 'Shadows2012', 'Whites2012', 'Blacks2012',
    'Vibrance', 'Saturation'].map(key => [key, number.min(-100).max(100).optional()])),
});

function runHandoff(tool, args, context) {
  return runPython('hdr_and_handoff.py', [], context?.signal, JSON.stringify({ tool, args }));
}

const daemonOptions = { operation_key: operationKey.optional(), use_daemon: z.boolean().default(false) };

async function runWithLedger({ operation_key, use_daemon }, operation, sourcePaths, output, timeout, work, context) {
  if (!use_daemon) return work(context?.signal);
  if (!operation_key) throw new Error('use_daemon requires operation_key');
  const { signal, stateDir } = context ?? {};
  const client = await connectCreativeDaemon(false, stateDir);
  const spec = { operation_key, executor: 'external', mode: 'write', hostApp: 'lightroom',
    sourcePaths, timeoutMs: Math.min(1200000, timeout + 75000), payload: { operation, output } };
  const { job, reclaimed } = await client.submitOrReclaimJob(spec, {
    waitForDispatch: true, signal, timeoutMs: Math.min(1200000, timeout + 75000),
  });
  if (reclaimed || job.state !== 'Dispatched') {
    return { ...(job.result ?? {}), ok: ['Landed', 'ReopenVerified'].includes(job.state),
      daemon: { job_id: job.id, state: job.state, reclaimed } };
  }
  let started = false;
  try {
    const outcome = await client.withVramLease({ ownerId: job.id, estimatedVramMiB: 2048, onInsufficient: 'queue' },
      async (lease, leasedSignal) => {
        started = true;
        return { result: await work(leasedSignal), lease_id: lease.id ?? lease.leaseId ?? null };
      }, { signal });
    if (!started) {
      const receipt = { code: 'VRAM_LEASE_UNAVAILABLE', scheduling: outcome };
      const failed = await client.transitionJob(job.id, { state: 'Failed', receipt });
      return { ok: false, ...receipt, daemon: { job_id: job.id, state: failed.state } };
    }
    const state = outcome.result.ok === false ? 'Failed' : 'Landed';
    const finished = await client.transitionJob(job.id, { state, result: outcome.result,
      receipt: { operation, lease_id: outcome.lease_id } });
    return { ...outcome.result, daemon: { job_id: job.id, state: finished.state, reclaimed: false } };
  } catch (error) {
    const state = started ? 'Unknown' : 'Failed';
    try { await client.transitionJob(job.id, { state, receipt: { error: error.message } }); }
    catch (transitionError) { error.message += ' (daemon reconciliation: ' + transitionError.message + ')'; }
    throw error;
  }
}

// Pillow returns rational TIFF resolution tags. Convert only those numeric metadata
// values when serializing the existing physical verifier's receipt.
const verifyImage = String.raw`
import json
from numbers import Rational
from pathlib import Path
import sys
from scripts.core.color_pipeline_contract import ColorPipelineContract, DELIVERY_PROFILES
from scripts.core.verify_engine import verify_deliverable_physical

def load(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))

def encode(value):
    if isinstance(value, Rational):
        return float(value)
    raise TypeError(f"Unsupported verification metadata: {type(value).__name__}")

media, policy, contract_path, roi = sys.argv[1:]
profile = policy if policy in DELIVERY_PROFILES else load(policy)
contract = load(contract_path) if contract_path else None
if contract_path:
    validated = ColorPipelineContract.validate(contract, base_dir=Path(contract_path).parent)
    if not validated["passed"]:
        print(json.dumps({"layer": "deliverable", **validated, "metrics": {}}))
        raise SystemExit(0)
result = verify_deliverable_physical(media, profile, contract, roi_output=roi or None)
print(json.dumps(result, default=encode, allow_nan=False))
`;

async function verifyDeliverable({ media_path, profile, policy_path, color_contract_path, roi_output }, context) {
  if ((profile === undefined) === (policy_path === undefined)) throw new Error('Supply exactly one of profile or policy_path');
  const media = resolve(media_path);
  if (!/\.(?:tiff?|png|jpe?g|webp|exr|bmp)$/i.test(media)) throw new Error('Choose a supported image deliverable');
  const flags = ['-B', '-X', 'utf8', '-c', verifyImage, media, profile ?? resolve(policy_path),
    color_contract_path ? resolve(color_contract_path) : '', roi_output ? resolve(roi_output) : ''];
  return run(python312(), flags, 360000, context?.signal);
}

const definitions = {
  lightroom_xmp_sidecar: {
    description: 'Inspect an XMP/ACR pair or merge scalar XMP changes into a new protected copy.',
    schema: z.discriminatedUnion('action', [
      z.strictObject({ action: z.literal('inspect'), source_path: pathInput, raw_path: pathInput.optional(),
        require_acr: z.boolean().default(false) }),
      z.strictObject({ action: z.literal('patch-copy'), source_path: pathInput, output_path: pathInput,
        updates: z.record(z.string(), z.union([z.string(), number, z.boolean(), z.null()])),
        raw_path: pathInput.optional(), require_acr: z.boolean().default(false) }),
    ]),
    async run({ action, source_path, output_path, raw_path, require_acr, updates }, context) {
      const flags = [action, resolve(source_path)];
      if (action === 'patch-copy') {
        const data = JSON.stringify(updates);
        if (data.length > 14000) throw new Error('XMP patch exceeds the CLI argument budget');
        flags.push(resolve(output_path), '--updates', data);
      }
      if (raw_path) flags.push('--raw-path', resolve(raw_path));
      if (require_acr) flags.push('--require-acr');
      return runPython('xmp_sidecar.py', flags, context?.signal);
    },
  },
  lightroom_verify_deliverable: {
    description: 'Decode a delivered image and verify color, bit depth, ICC, print DPI and optional 100% ROI proof.',
    schema: z.strictObject({ media_path: pathInput, profile: z.enum(['print-cmyk', 'web-srgb']).optional(),
      policy_path: pathInput.optional(), color_contract_path: pathInput.optional(), roi_output: pathInput.optional() }),
    run: verifyDeliverable,
  },
  lightroom_daemon_control: {
    description: 'Query creative daemon, VRAM or keyed job status, or claim a ledger probe.',
    schema: daemonControlSchema,
    run: (args, context) => runDaemonControl('lightroom', args, context?.stateDir),
  },
  lightroom_photo_triage: {
    description: 'Analyze local photo previews, group similar images, and write triage reports with per-photo diagnostics.',
    schema: z.strictObject({
      images_dir: pathInput.optional(), metadata_json: pathInput.optional(), manifest: pathInput.optional(),
      out_dir: pathInput, yunet_model: pathInput.optional(), burst_gap: number.nonnegative().optional(),
      burst_hamming: z.int().min(0).max(64).optional(), lighting_ev_tol: number.nonnegative().optional(),
      lighting_hist_sim: number.min(0).max(1).optional(), dup_window: number.nonnegative().optional(),
      dup_hamming: z.int().min(0).max(64).optional(), min_face_px: z.int().positive().optional(),
      sharpness_min: number.nonnegative().optional(),
    }),
    async run({ out_dir, ...input }) {
      if (!input.images_dir && !input.manifest) throw new Error('Supply images_dir or manifest');
      const flags = ['--out-dir', resolve(out_dir)];
      for (const [key, value] of Object.entries(input)) {
        flags.push('--' + triageOptions[key], triagePaths.has(key) ? resolve(value) : String(value));
      }
      const result = await runPython('photo_triage.py', flags);
      return {
        ...result,
        report_path: join(result.out_dir, 'triage_report.json'),
        markdown_path: join(result.out_dir, 'triage_summary.md'),
      };
    },
  },
  lightroom_batch_sync: {
    description: 'Run the local Lightroom batch synchronization manifest, preflight only, or reconcile its existing journal.',
    schema: z.strictObject({
      input: pathInput, out_dir: pathInput, dry_run_only: z.boolean().default(false),
      reconcile: z.boolean().default(false), timeout_ms: z.int().min(330000).max(2147483647).default(360000),
      ...daemonOptions,
    }),
    async run({ input, out_dir, dry_run_only, reconcile, timeout_ms, ...daemon }, context) {
      if (dry_run_only && reconcile) throw new Error('Choose dry_run_only or reconcile');
      const flags = ['--input', resolve(input), '--out', resolve(out_dir), '--timeout-ms', String(timeout_ms)];
      if (dry_run_only) flags.push('--dry-run-only');
      if (reconcile) flags.push('--reconcile');
      const action = reconcile ? 'reconcile' : dry_run_only ? 'preflight' : 'apply';
      return runWithLedger(daemon, 'batch_sync:' + action, [resolve(input)], resolve(out_dir), timeout_ms,
        signal => run(process.execPath, [join(workflow, 'batch_sync.mjs'), ...flags], undefined, signal), context);
    },
  },
  lightroom_merge_photo_series: {
    description: 'Exposure-fuse aligned brackets into a 16-bit TIFF or stitch overlapping images into a new panorama TIFF.',
    schema: z.strictObject({
      operation: z.enum(['exposure', 'panorama']), output: pathInput, inputs: z.array(pathInput).min(2),
      projection: z.enum(['planar', 'panorama']).default('panorama'), require_icc: z.boolean().default(false),
      ...daemonOptions,
    }),
    async run({ operation, output, inputs, projection, require_icc, ...daemon }, context) {
      if (operation === 'exposure' && inputs.length < 3) throw new Error('Use at least three aligned bracket exposures');
      const flags = [operation, resolve(output), ...inputs.map(input => resolve(input)), '--projection', projection];
      if (require_icc) flags.push('--require-icc');
      return runWithLedger(daemon, 'merge_photo_series:' + operation + ':' + projection + ':' + require_icc,
        inputs.map(input => resolve(input)), resolve(output), 360000,
        signal => runPython('merge-photo-series.py', flags, signal), context);
    },
  },
  lightroom_hdr_and_profiles: {
    description: 'Inspect or copy HDR and profile strength settings in XMP with an explicit PQ or HLG delivery contract.',
    schema: z.discriminatedUnion('mode', [
      z.strictObject({ mode: z.literal('inspect'), ...hdrFields }),
      z.strictObject({ mode: z.literal('patch-copy'), ...hdrFields, output_path: fullPath, updates: hdrUpdates }),
    ]),
    run: (args, context) => runHandoff('hdr', args, context),
  },
  lightroom_watch_and_print_handoff: {
    description: 'Hash watched RAW/TIFF files for virtual-copy intake or validate print layouts and embedded ICC before handoff.',
    schema: z.discriminatedUnion('mode', [
      z.strictObject({ mode: z.literal('watch_intake'), watch_directory: fullPath,
        known_sources: z.record(fullPath, sha256).optional(), initial_settings: developAdjustments.optional(),
        manifest_path: fullPath.optional() }),
      z.strictObject({ mode: z.literal('print_album_handoff'), images: z.array(fullPath).min(1).max(1000),
        trim_width_mm: number.min(0.1).max(10000), trim_height_mm: number.min(0.1).max(10000),
        bleed_mm: number.min(0).max(150), min_dpi: number.min(300).max(10000).optional(),
        icc_profile_sha256: sha256.optional(), manifest_path: fullPath.optional() }),
    ]),
    run: (args, context) => runHandoff('handoff', args, context),
  },
};

export const lightroomRecipes = new Map(Object.entries(definitions).map(([name, { description, schema, run }]) => [
  name,
  {
    tool: { name, description, inputSchema: { type: 'object', ...z.toJSONSchema(schema) } },
    async call(input, context) {
      try {
        const result = await run(schema.parse(input), context);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result,
          ...(result.passed === false || result.ok === false ? { isError: true } : {}) };
      } catch (error) {
        // Workflows own their structured stdout receipts. Preserve diagnostics on failure.
        const detail = error.stderr?.trim() || error.message;
        const result = { ok: false, error: detail, ...(Number.isInteger(error.code) ? { exit_code: error.code } : {}),
          ...(typeof error.code === 'string' ? { code: error.code } : {}) };
        return { isError: true, content: [{ type: 'text', text: detail }], structuredContent: result };
      }
    },
  },
]));
