import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { access, copyFile, link, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import { runCrossAppPipeline } from '../scripts/core/cross-app-pipeline.mjs';
import { IncrementalCache } from '../scripts/core/incremental-cache.mjs';
import { AssetLineageManifest, verifySourceImmutability } from '../scripts/core/work-order-ir.mjs';
import { runVisualServo } from '../scripts/core/visual-servo.mjs';
import { lightroomRecipes } from '../scripts/mcp/lightroom-recipes.mjs';
import { registerPhotoshopTailTools } from '../scripts/mcp/photoshop-tail-tools.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const [psSelection, psAdjust, psWarp, psBatch, psTimeline] = [
  'photoshop_selection_and_mask_ops', 'photoshop_adjustment_layers_and_lut', 'photoshop_warp_and_displace',
  'photoshop_stack_actions_and_batch', 'photoshop_timeline_and_stroke_handoff',
];
const python = process.platform === 'win32'
  ? join(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python312', 'python.exe') : 'python3.12';
const sha256 = value => createHash('sha256').update(value).digest('hex');

async function folder(t, name) {
  const path = await mkdtemp(join(tmpdir(), 'phase3-' + name + '-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

function photoshop(transport = { execute: () => assert.fail('An offline Photoshop call dispatched to a host') }) {
  const entries = new Map();
  const names = registerPhotoshopTailTools({ register: (name, entry) => entries.set(name, entry) }, transport);
  assert.deepEqual(names, [psSelection, psAdjust, psWarp, psBatch, psTimeline]);
  assert.equal(entries.has('photoshop_execute_script'), false);
  return async (name, input) => (await entries.get(name).handler(input)).structuredContent;
}

function jsx(plan, tokens) {
  assert.equal(plan.ok, true, JSON.stringify(plan));
  assert.equal(plan.dry_run, true);
  assert.equal(plan.generated_jsx_bytes, Buffer.byteLength(plan.generated_jsx));
  assert.doesNotThrow(() => new Script(plan.generated_jsx));
  assert.equal((plan.generated_jsx.match(/\.suspendHistory\(/g) ?? []).length, 1);
  for (const token of ['source.duplicate()', 'readback(reopened', ...tokens]) assert.ok(plan.generated_jsx.includes(token), token);
}

test('Photoshop P04 persists a selection plan and requires a zero-delta mask complement', async t => {
  const directory = await folder(t, 'selection');
  const source_path = join(directory, 'source.psd'), output_path = join(directory, 'copy.psd');
  await writeFile(source_path, 'original');
  const call = photoshop();
  const args = { source_path, output_path, dry_run: true, operations: [
    { kind: 'color_range', minimum_lab: [1, -4, 0], maximum_lab: [81, 12, 21], fuzziness: 60 },
    { kind: 'feather', radius_px: 2 }, ...['expand', 'contract', 'border', 'smooth'].map(mode => ({ kind: 'modify', mode, radius_px: 2 })),
    ...['add_to', 'subtract_from', 'intersect_with'].map(kind => ({ kind, channel_name: 'Alpha' })),
    { kind: 'vector_mask', path_name: 'Cutout', layer_name: 'Foreground' },
  ] };
  const plan = await call(psSelection, args);
  jsx(plan, ['act("ClrR"', 'doc.selection.feather', 'doc.selection.smooth', 'SelectionType.INTERSECT', 'hasVectorMask']);
  assert.equal(plan.validated_input.mask_complement_check.allowed_changed_pixels, 0);
  assert.equal(plan.validated_input.mask_complement_check.mask_channel, 'Creative Selection');
  const alias = join(directory, 'alias.psd');
  await link(source_path, alias);
  assert.equal((await call(psSelection, { ...args, output_path: alias })).code, 'OUTPUT_ALIASES_SOURCE');
  assert.equal((await call(psSelection, { ...args, script: 'app.open()' })).ok, false);
  await assert.rejects(access(output_path), { code: 'ENOENT' });
});

const sRGB = (depth, profile = null) => ({
  reference_domain: 'display_referred', primaries: 'bt709', white_point: 'd65', transfer_function: 'srgb',
  matrix_coefficients: 'rgb', code_range: 'full', bit_depth: depth, chroma_subsampling: 'rgb', alpha_mode: 'none',
  icc_profile_sha256: profile, ocio_config_sha256: null, input_transform: null, output_transform: null, luts: [],
});

test('Photoshop P06 adjustment descriptors gate cube annotations, contract binding and order', async t => {
  const directory = await folder(t, 'adjustment');
  const source_path = join(directory, 'original.psd'), output_path = join(directory, 'adjusted.psd');
  const lut_path = join(directory, 'test.cube');
  const cube = 'LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n';
  await writeFile(source_path, 'unmodified');
  await writeFile(lut_path, cube);
  const call = photoshop();
  const lookup = { kind: 'color_lookup', name: 'Lookup', lut_path };
  const args = { source_path, output_path, dry_run: true };
  const refused = await call(psAdjust, { ...args, adjustments: [lookup] });
  assert.equal(refused.code, 'UNANNOTATED_LUT_FORBIDDEN');
  assert.equal(Object.hasOwn(refused, 'generated_jsx'), false);
  const annotated = '# INPUT_SPACE: sRGB\n# OUTPUT_SPACE: sRGB\n' + cube;
  await writeFile(lut_path, annotated);
  const contract = sRGB(16);
  contract.luts = [{ path: lut_path, input_space: 'sRGB', output_space: 'sRGB', sha256: sha256(annotated) }];
  const adjustments = [
    { kind: 'curves', name: 'Curve', points: [[0, 0], [125, 140], [255, 255]] },
    { kind: 'levels', name: 'Levels', input: [5, 253], gamma: 1.1 },
    { kind: 'hue_saturation', name: 'Hue', hue: 10, saturation: -5, lightness: 0 },
    { kind: 'color_balance', name: 'Balance', shadows: [0, 0, 0], midtones: [1, -2, 1], highlights: [0, 0, 0] },
    { kind: 'selective_color', name: 'Selective', colors: [{ range: 'reds', cyan: 10, magenta: 0, yellow: 0, black: 0 }] },
    { kind: 'gradient_map', name: 'Gradient', stops: [{ position: 0, rgb: [0, 0, 0] }, { position: 100, rgb: [255, 255, 255] }] },
    { ...lookup, color_contract: contract },
  ];
  const plan = await call(psAdjust, { ...args, adjustments });
  jsx(plan, ['adjustmentLayer', 'Crvs', 'Lvls', 'HStr', 'ClrB', 'SlcC', 'GdMp', 'LUT3DFileData']);
  assert.deepEqual(plan.validated_input.adjustments.map(item => item.kind), adjustments.map(item => item.kind));
  assert.equal(plan.validated_input.adjustments.at(-1).lut_validation.sha256, sha256(annotated));
  assert.equal((await call(psAdjust, { ...args, adjustments: [{ ...lookup, color_contract: sRGB(16) }] })).code,
    'LUT_CONTRACT_MISSING_ENTRY');
  assert.equal((await call(psAdjust, { ...args, adjustments: [{ ...adjustments[0], points: [[100, 25], [8, 15]] }] })).code,
    'INVALID_ORDER');
});

test('Photoshop P10 wraps all typed warp operations in a Smart Object before mutating', async t => {
  const directory = await folder(t, 'warp');
  const source_path = join(directory, 'source.psd'), output_path = join(directory, 'warped.psd');
  const map_path = join(directory, 'displace.psd'), mesh_path = join(directory, 'native.msh');
  await Promise.all([writeFile(source_path, 'image'), writeFile(map_path, 'map'), writeFile(mesh_path, 'mesh')]);
  const call = photoshop();
  const args = { source_path, output_path, dry_run: true, layer_name: 'Editable' };
  const source_quad = [[20, 20], [90, 20], [90, 90], [20, 90]];
  const target_quad = [[25, 20], [95, 20], [90, 90], [20, 90]];
  for (const [operation, parameters, event] of [
    ['perspective_warp', { source_quad, target_quad }, 'perspectiveWarpTransform'],
    ['displace', { map_path, horizontal_scale: 12, vertical_scale: -9 }, 'act("Dspl", desc)'],
    ['liquify_mesh', { mesh_path }, 'liquifyMesh'],
  ]) {
    const plan = await call(psWarp, { ...args, operation, ...parameters });
    jsx(plan, ['newPlacedLayer', event, 'Editable warp or filter changed on reopening']);
    assert.ok(plan.generated_jsx.indexOf('newPlacedLayer') < plan.generated_jsx.indexOf(event));
    assert.ok(plan.reopen_checks.includes('inspect_roi_at_100_percent'));
  }
  const invalid = await call(psWarp, { ...args, operation: 'perspective_warp', source_quad,
    target_quad: [target_quad[0], target_quad[2], target_quad[1], target_quad[3]] });
  assert.equal(invalid.code, 'INVALID_QUAD');
  const absent = await call(psWarp, { ...args, operation: 'displace', map_path: join(directory, 'absent.psd'),
    horizontal_scale: 1, vertical_scale: 1 });
  assert.equal(absent.ok, false);
});

test('Photoshop P15 stack, literal Action names and guarded CSV SHA-256 manifests', async t => {
  const directory = await folder(t, 'batch');
  const source_path = join(directory, 'one.psd'), other = join(directory, 'two.psd'), output_path = join(directory, 'stack.psd');
  const action_path = join(directory, 'recipe.atn'), csv_path = join(directory, 'variables.csv');
  await Promise.all([writeFile(source_path, 'one'), writeFile(other, 'two'), writeFile(action_path, 'opaque fixture')]);
  const call = photoshop();
  const args = { source_path, output_path, dry_run: true };
  for (const [mode, charId] of Object.entries({ mean: 'avrg', median: 'medn', maximum: 'maxx', minimum: 'minn' })) {
    const plan = await call(psBatch, { ...args, operation: 'focus_median_stack', mode, inputs: [other] });
    jsx(plan, ['applyImageStackPluginRenderer', 'mode.putClass(s("imageStackPlugin"), c(modes[plan.mode]))',
      'newPlacedLayer', 'targetLayersIDs', 'ids.length < 2', mode + ': "' + charId + '"']);
    assert.equal(plan.validated_input.mode, mode);
  }
  const action = { ...args, action_path, operation: 'play_action', action_set: 'Studio Set', action_name: 'Tone 1' };
  jsx(await call(psBatch, action), ['eventId(executeActionGet(ref))', 'app.doAction(plan.action_name, plan.action_set)']);
  assert.equal((await call(psBatch, { ...action, action_name: 'x"; $.evalFile("payload")' })).ok, false);
  assert.equal((await call(psBatch, { ...action, jsx: 'alert(1)' })).ok, false);
  const output2 = join(directory, 'batch-output.psd');
  const quotes = value => '"' + value.replaceAll('"', '""') + '"';
  const row = (input, output, hash) => [input, output, hash, 'Sale, "special"'].map(quotes).join(',');
  const content = (a, b) => '\uFEFFinput_path,output_path,expected_sha256,banner\r\n' +
    row(source_path, a, sha256('future')) + '\r\n' + row(other, b, '');
  await writeFile(csv_path, content(output_path, output2));
  const batch = await call(psBatch, { operation: 'csv_batch_plan', csv_path });
  assert.equal(batch.execution, 'plan_only');
  assert.equal(batch.jobs.length, 2);
  assert.equal(batch.jobs[0].input_sha256, sha256('one'));
  assert.equal(batch.jobs[0].expected_output_sha256, sha256('future'));
  assert.equal(batch.jobs[0].variables.banner, 'Sale, "special"');
  assert.equal(batch.jobs[1].expected_output_sha256, null);
  assert.equal(batch.csv_sha256, sha256(await readFile(csv_path)));
  await writeFile(csv_path, content(output_path, output_path));
  assert.equal((await call(psBatch, { operation: 'csv_batch_plan', csv_path })).code, 'BATCH_OUTPUT_REUSED');
  await writeFile(csv_path, content(output_path, source_path));
  assert.equal((await call(psBatch, { operation: 'csv_batch_plan', csv_path })).code, 'OUTPUT_ALIASES_SOURCE');
});

test('Photoshop P16 frame, keyframe, stroke and pressure handoff plans', async t => {
  const directory = await folder(t, 'timeline');
  const source_path = join(directory, 'source.psd'), output_path = join(directory, 'copy.psd');
  await writeFile(source_path, 'protected PSD');
  const call = photoshop();
  const args = { source_path, output_path, dry_run: true };
  jsx(await call(psTimeline, { ...args, operation: 'initialize_frame_animation',
    frames: [{ delay_s: 0.1, visible_layers: ['Hero'] }, { delay_s: 0.2, visible_layers: [] }] }),
  ['makeFrameAnimation', 'animationFrameDelay', 'frameCount()']);
  jsx(await call(psTimeline, { ...args, operation: 'initialize_keyframes', layer_name: 'Hero', frame_rate: 24,
    keyframes: [{ frame: 0, opacity: 0 }, { frame: 12, opacity: 100 }] }), ['animationKey', 'opacityTrack', 'keyframeCount()']);
  jsx(await call(psTimeline, { ...args, operation: 'stroke_path', layer_name: 'Stroke', path_name: 'Bezier',
    points: [{ anchor: [10, 10], right: [20, 12] }, { anchor: [30, 40], left: [28, 39] }],
    brush: { size_px: 24, hardness: 70, opacity: 55 } }),
  ['PathPointInfo', 'return [coords[0], coords[1]]', 'strokePath(ToolType.BRUSH, false)']);
  const handoff = await call(psTimeline, { ...args, operation: 'human_handoff', layer_name: 'Pressure',
    brush: { size_px: 20 } });
  assert.equal(handoff.human_handoff_manifest.layer_name, 'Pressure');
  assert.equal(handoff.human_handoff_manifest.handoff_point, 'paint_pressure_strokes_on_named_layer_in_work_copy');
  assert.equal(handoff.human_handoff_manifest.native_pressure_strokes_created, false);
  assert.equal(Object.hasOwn(handoff, 'generated_jsx'), false);
});

test('Photoshop can publish a mocked native copy only after reopen and an exclusive destination check', async t => {
  const directory = await folder(t, 'ps-work-copy');
  const source_path = join(directory, 'source.psd'), output_path = join(directory, 'copy.psd');
  await writeFile(source_path, 'protected');
  let dispatches = 0;
  const call = photoshop({ async execute(script) {
    dispatches++;
    assert.equal((script.match(/\.suspendHistory\(/g) ?? []).length, 1);
    const destination = JSON.parse(script.match(/var destination = new File\((.+)\);/)[1]);
    await writeFile(destination, 'mock native PSD copy', { flag: 'wx' });
    return JSON.stringify({ ok: true, edit: { selection_channel: 'Creative Selection' }, reopen: { native: { found: true } } });
  } });
  const args = { source_path, output_path, operations: [{ kind: 'color_range', minimum_lab: [0, 0, 0], maximum_lab: [80, 10, 10] }] };
  const report = await call(psSelection, args);
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.sha256, sha256('mock native PSD copy'));
  assert.deepEqual(Object.values(report.source_hashes), [sha256('protected')]);
  assert.equal(await readFile(source_path, 'utf8'), 'protected');
  const overwrite = await call(psSelection, args);
  assert.equal(overwrite.code, 'OUTPUT_EXISTS');
  assert.equal(dispatches, 1);
  assert.equal((await readdir(directory)).some(name => name.startsWith('.photoshop-tail-')), false);
});

test('Lightroom L10/L14 typed facade invokes the Python sidecar and watch plans', async t => {
  const directory = await folder(t, 'lightroom-facade');
  const source_path = join(directory, 'source.xmp');
  await writeFile(source_path, '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    '<rdf:Description xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" crs:PresetAmount="100"/></rdf:RDF>');
  await writeFile(join(directory, 'photo.TIFF'), 'photo bytes');
  const hdr = await lightroomRecipes.get('lightroom_hdr_and_profiles').call({ mode: 'inspect', source_path });
  assert.equal(hdr.isError, undefined, JSON.stringify(hdr));
  assert.equal(hdr.structuredContent.hdr_profile_fields[0].PresetAmount, '100');
  const entry = lightroomRecipes.get('lightroom_watch_and_print_handoff');
  const watch = await entry.call({ mode: 'watch_intake', watch_directory: directory });
  assert.equal(watch.isError, undefined, JSON.stringify(watch));
  assert.equal(watch.structuredContent.camera_shutter_control, false);
  assert.equal(watch.structuredContent.items[0].source.sha256, sha256('photo bytes'));
  assert.equal((await entry.call({ mode: 'watch_intake', watch_directory: directory, launch_camera: true })).isError, true);
});

const targets = { luminance: 0.5, contrast: [0.35, 0.55] };
const guards = { skin: { hue: [350, 20], saturation: [0.2, 0.6] }, max_highlight_clipping: 0.02, max_shadow_clipping: 0.02 };
const measurements = exposure => ({ lab_a: 0, lab_b: 0, luminance: 0.4 + 0.4 * exposure, contrast: 0.45,
  skin_hue: 355, skin_saturation: exposure > 0.3 ? 0.8 : 0.4,
  highlight_clipping: exposure > 0.3 ? 0.15 : 0.005, shadow_clipping: 0.01 });

test('Visual servo shrinks bounded steps and restores each rejected point with clipping or skin violations', async () => {
  const applyTrail = [];
  let current;
  const servo = await runVisualServo({ initial: { exposure: 0 }, bounds: { exposure: [-1, 1] }, targets, guards,
    async apply(point, context) { current = point.exposure; applyTrail.push({ current, ...context }); },
    async measure(point) { assert.equal(point.exposure, current); return measurements(current); } });
  assert.equal(servo.ok, true);
  assert.equal(servo.parameters.exposure, 0.25);
  assert.equal(current, 0.25);
  assert.equal(servo.diagnostics.termination, 'target_met');
  assert.ok(servo.iterations <= 8);
  const refused = servo.trajectory.filter(event => event.decision === 'rejected');
  assert.deepEqual(refused[0].violations, ['HIGHLIGHT_CLIPPING', 'SKIN_SATURATION']);
  assert.equal(refused[1].reason, 'no_improvement');
  assert.deepEqual(applyTrail.filter(event => event.phase === 'rollback').map(event => event.current), [0, 0]);
  assert.ok(servo.trajectory.at(-1).step < refused[0].step);
  const accepted = servo.trajectory.filter(event => ['baseline', 'accepted'].includes(event.decision));
  assert.ok(accepted[1].loss < accepted[0].loss);
});

test('Visual servo rejects invalid guards and iteration limits and handles a failed evaluation', async () => {
  const options = { initial: { exposure: 0 }, bounds: { exposure: [-1, 1] }, targets, guards };
  await assert.rejects(runVisualServo({ ...options, maxIterations: 9, measure: () => measurements(0) }), /maxIterations/);
  let current = null;
  const fault = await runVisualServo({ ...options,
    apply: point => { current = point.exposure; },
    measure: () => {
      if (current > 0) throw new Error('preview did not render');
      return measurements(current);
    },
  });
  assert.equal(fault.ok, false);
  assert.equal(fault.diagnostics.termination, 'evaluation_failed');
  assert.equal(current, 0);
  const unsafe = await runVisualServo({ ...options, measure: () => ({ ...measurements(0), shadow_clipping: 0.4 }) });
  assert.equal(unsafe.diagnostics.termination, 'initial_guard_violation');
  assert.equal(unsafe.iterations, 0);
});

function generateImages(directory) {
  const code = `
import hashlib, json, numpy as np, sys, tifffile
from pathlib import Path
from PIL import Image, ImageCms
p = Path(sys.argv[1])
icc = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
rgb = np.zeros((32, 48, 3), dtype=np.uint16)
rgb[:, :, 0] = 23550
rgb[:, :, 1] = 15550
rgb[:, :, 2] = 9550
for name, value in (("16-bit.tif", 0), ("retouched.tif", 550)):
    tifffile.imwrite(p / name, rgb + value, photometric="rgb", extratags=[(34675, "B", len(icc), icc, False)])
Image.new("RGB", (48, 32), (17, 25, 92)).save(p / "8-bit.png", icc_profile=icc)
print(json.dumps({"icc": hashlib.sha256(icc).hexdigest()}))
`;
  const result = spawnSync(python, ['-B', '-X', 'utf8', '-', directory], {
    cwd: root, encoding: 'utf8', input: code, windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return JSON.parse(result.stdout);
}

function order(pipeline, contract, path) {
  const fromLightroom = pipeline === 'lrc_to_ps_to_lrc';
  const sourceHost = fromLightroom ? 'lightroom' : 'resolve';
  const build = (app, id, payload) => ({ step_id: id, host_app: app, payload });
  const lr = (module, method) => ({ kind: 'lr_sdk', module, method, args: [] });
  const resolve = (object_type, method) => ({ kind: 'resolve_api', object_type, method, args: [] });
  return { schema: 'creative-work-order/v1', work_order_id: 'phase3-pipeline', operation_key: 'phase3-01',
    host_app: 'cross_app', precondition_revision: 'fixture-host-v1', color_contract: contract, verification_profile: 'phase3',
    steps: [
      build(sourceHost, 'inlet', fromLightroom ? lr('LrExportSession', 'doExportOnCurrentTask') : resolve('Timeline', 'ExportFrame')),
      build('photoshop', 'edit', { kind: 'action_manager', event: 'make', descriptor: { type: 'adjustmentLayer' } }),
      ...(fromLightroom ? [] : [build('resolve', 'fusion', resolve('FusionComp', 'AddTool'))]),
      build(sourceHost, 'return', fromLightroom ? lr('LrCatalog', 'addPhoto') : resolve('Timeline', 'InsertFusionComposition')),
    ], delivery_targets: [{ path, profile: 'web-srgb' }] };
}

function revision(host_app) {
  return { host_app, software_version: 'fixture', host_uid: 'local-offline', plugin_fingerprint: 'b'.repeat(64),
    patch_fingerprint: 'f'.repeat(64) };
}

test('Lightroom → Photoshop → Lightroom keeps verified TIFF on failure, reuses cache and resumes the pending edit', async t => {
  let cache;
  t.after(() => cache?.close());
  const directory = await folder(t, 'lrc-pipeline');
  const source = join(directory, 'source.dng');
  await writeFile(source, 'immutable Lightroom original');
  const { icc } = generateImages(directory);
  const contract = sRGB(16, icc);
  const pipeline = 'lrc_to_ps_to_lrc';
  const workOrder = order(pipeline, contract, 'delivered.tif');
  cache = new IncrementalCache({ rootDir: join(directory, 'cache') });
  let inletCalls = 0, fail = true;
  const adapters = {
    async exportLightroomTiff({ outputPath, steps }) {
      inletCalls++;
      assert.equal(steps[0].step_id, 'inlet');
      await copyFile(join(directory, '16-bit.tif'), outputPath);
    },
    async refineInPhotoshop({ outputPath, handoffPath, steps }) {
      assert.equal(steps[0].step_id, 'edit');
      assert.equal(sha256(await readFile(handoffPath)), sha256(await readFile(join(directory, '16-bit.tif'))));
      await copyFile(join(directory, 'retouched.tif'), outputPath);
      if (fail) throw new Error('Deliberate edit interruption');
    },
  };
  const options = { pipeline, workOrder, sourcePaths: [source], outputDir: directory,
    hostRevision: revision('lightroom'), adapters, cache, lightroomPhotoId: 45, pythonBin: python };
  const first = await runCrossAppPipeline(options);
  assert.equal(first.ok, false, JSON.stringify(first));
  assert.equal(first.failure.stage, 'delivery');
  assert.equal(first.next_stage, 'delivery');
  assert.equal(first.completed.handoff.verification.deliverable.metrics.image.bit_depth, 16);
  assert.equal(first.source_immutability.passed, true);
  await assert.rejects(access(join(directory, 'delivered.tif')), { code: 'ENOENT' });
  const saved = JSON.parse(await readFile(first.checkpoint_path, 'utf8'));
  assert.equal(saved.status, 'interrupted');
  const lineage = new AssetLineageManifest(JSON.parse(await readFile(first.lineage_path, 'utf8')));
  assert.equal(verifySourceImmutability(lineage).passed, true);
  assert.equal(lineage.value.derived_hashes[first.completed.handoff.path], first.completed.handoff.sha256);
  const cached = await runCrossAppPipeline(options);
  assert.equal(cached.completed.handoff.cache_hit, true);
  assert.equal(inletCalls, 1);
  fail = false;
  const resumed = await runCrossAppPipeline({ ...options, resumePath: first.checkpoint_path });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.completed.handoff.path, first.completed.handoff.path);
  assert.equal(inletCalls, 1);
  assert.equal(resumed.completed.delivery.verification.deliverable.passed, true);
  const handback = JSON.parse(await readFile(resumed.completed.return.path, 'utf8'));
  assert.equal(handback.action, 'import_and_stack');
  assert.equal(handback.stack_with.catalog_photo_id, 45);
  assert.equal(handback.stack_with.source_path, realpathSync.native(source));
  assert.equal(await readFile(source, 'utf8'), 'immutable Lightroom original');
  assert.equal((await readdir(directory)).some(name => name.endsWith('.lock')), false);
  await writeFile(first.completed.handoff.path, 'changed after checkpoint');
  await assert.rejects(runCrossAppPipeline({ ...options, resumePath: first.checkpoint_path }), { code: 'RESUME_ARTIFACT_CHANGED' });
});

test('Resolve → Photoshop/Fusion requires all three verification layers before publishing and resumes from the still', async t => {
  const directory = await folder(t, 'resolve-pipeline');
  const { icc } = generateImages(directory);
  const source = join(directory, 'source.drp');
  await writeFile(source, 'immutable Resolve project');
  const pipeline = 'resolve_to_ps_fusion';
  const timeline = { id: 'program', frame: 72, timecode: '01:00:03:00' };
  let reopenMatches = false, exported = 0;
  const options = { pipeline, workOrder: order(pipeline, sRGB(8, icc), 'graphic.png'), timeline,
    sourcePaths: [source], outputDir: directory, hostRevision: revision('resolve'), pythonBin: python,
    adapters: {
      async exportResolveStill({ outputPath, timeline: observed }) {
        exported++;
        assert.deepEqual(observed, timeline);
        await copyFile(join(directory, '8-bit.png'), outputPath);
      },
      async buildGraphics({ outputPath, steps, handoffPath }) {
        assert.deepEqual(steps.map(step => step.step_id), ['edit', 'fusion']);
        await copyFile(handoffPath, outputPath);
        return { before: { nodes: [{ id: 'title', type: 'TextPlus' }] },
          after: { nodes: [{ id: 'title', type: reopenMatches ? 'TextPlus' : 'Background' }] } };
      },
    },
  };
  const failed = await runCrossAppPipeline(options);
  assert.equal(failed.failure.code, 'PIPELINE_VERIFICATION_FAILED', JSON.stringify(failed));
  assert.equal(failed.failure.verification.structure.passed, true);
  assert.equal(failed.failure.verification.reopen.passed, false);
  assert.equal(failed.failure.verification.deliverable.passed, true);
  assert.equal(failed.next_stage, 'delivery');
  assert.equal(failed.source_immutability.passed, true);
  reopenMatches = true;
  const passed = await runCrossAppPipeline({ ...options, resumePath: failed.checkpoint_path });
  assert.equal(passed.ok, true, JSON.stringify(passed));
  assert.equal(exported, 1);
  assert.deepEqual(Object.keys(passed.completed.delivery.verification), ['structure', 'reopen', 'deliverable']);
  assert.ok(Object.values(passed.completed.delivery.verification).every(result => result.passed));
  const returned = JSON.parse(await readFile(passed.completed.return.path, 'utf8'));
  assert.deepEqual(returned.timeline, timeline);
  assert.equal(returned.action, 'compose_in_resolve');
});
