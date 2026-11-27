import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import { Client } from '../runtime/photoshop/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../runtime/photoshop/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import { ensureDaemonRunning } from '../scripts/daemon/daemon-client.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const python = process.platform === 'win32'
  ? join(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python312', 'python.exe') : 'python3.12';
const sha = data => createHash('sha256').update(data).digest('hex');

async function scratch(t) {
  const path = await mkdtemp(join(root, '.phase2-node-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

function py(code, paths = []) {
  const result = spawnSync(python, ['-B', '-X', 'utf8', '-', ...paths],
    { input: code, encoding: 'utf8', windowsHide: true, cwd: root });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout.trim();
}

async function stdio(args, env, fn) {
  const transport = new StdioClientTransport({ command: process.execPath,
    args, cwd: root, env: { ...process.env, ...env }, stderr: 'pipe' });
  const client = new Client({ name: 'creative-phase2', version: '1' });
  const errors = [];
  let stderr = '';
  client.onerror = error => errors.push(error.message);
  transport.stderr?.on('data', data => { stderr += data; });
  try {
    await client.connect(transport, { timeout: 20000 });
    await fn(client);
    assert.deepEqual(errors, []);
  } catch (error) {
    throw new Error(error.message + '\n' + stderr, { cause: error });
  } finally {
    await client.close();
  }
}

async function invoke(client, name, args, expectError = false) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 });
  assert.equal(Boolean(result.isError), expectError, JSON.stringify(result));
  return result.structuredContent ?? JSON.parse(result.content[0].text);
}

const psLaunch = [
  "import { createPhotoshopServer } from './scripts/photoshop-mcp-local.mjs';",
  "import { PhotoshopTransportRouter } from './scripts/photoshop-transport-router.mjs';",
  "const {server, transport} = createPhotoshopServer({state:process.env.PHASE2_PS_STATE, mockRunning:false,",
  'mockRunner: async () => { throw new Error("Unexpected native dispatch"); }});',
  'if (!(transport instanceof PhotoshopTransportRouter)) throw new Error("Expected router on the normal server entry");',
  'process.stdin.once("end", () => { transport.close(); void server.stop(); });',
  'await server.start();',
];

function psStdio(temp, daemonPath, fn) {
  return stdio(['--input-type=module', '-e', psLaunch.join('\n')], {
    PHASE2_PS_STATE: join(temp, 'ps-transport'), PHOTOSHOP_MCP_HOME: join(temp, 'ps-home'),
    PHOTOSHOP_REMOTE_PASSWORD: '', PHOTOSHOP_TOOL_WHITELIST: 'photoshop_ping,photoshop_execute_script',
    PHOTOSHOP_INCLUDE_LOCAL_RECIPES: '1', CREATIVE_HOST_DAEMON_STATE_DIR: daemonPath,
  }, fn);
}

const psTools = ['photoshop_acr_smart_filter', 'photoshop_blend_if_and_styles', 'photoshop_luminosity_masks_and_channels',
  'photoshop_vector_path_and_typography', 'photoshop_color_preflight_and_print', 'photoshop_daemon_control'];
const printContract = {
  reference_domain: 'display_referred', primaries: 'icc', white_point: 'd50', transfer_function: 'icc',
  matrix_coefficients: 'cmyk', code_range: 'full', bit_depth: 16, chroma_subsampling: '4:4:4',
  alpha_mode: 'none', icc_profile_sha256: '1'.repeat(64), ocio_config_sha256: null,
  input_transform: null, output_transform: null, luts: [],
};

test('Photoshop stdio routes five fixed JSX plans and a daemon-only plan', async t => {
  const temp = await scratch(t);
  const source = join(temp, 'source.psd');
  const bytes = Buffer.from('immutable fixture');
  await writeFile(source, bytes);
  const alias = join(temp, 'alias.psd');
  await link(source, alias);
  const shade = { color: [1, 2, 3], angle: 120, distance: 8, spread: 4, size: 6 };
  const glow = { color: [20, 30, 40], spread: 2, size: 16 };
  const plans = [
    [psTools[0], { layer_name: '目标图层', adjustments: {
      temperature: 10, tint: -5, exposure: 0.35, contrast: 15, highlights: -17, shadows: 14,
      whites: 4, blacks: -3, texture: 9, clarity: 10, dehaze: 5, vibrance: 11, saturation: -3,
      sharpening: 60, noise_reduction: 15, color_noise_reduction: 10,
    } }, ['Adobe Camera Raw Filter', 'newPlacedLayer', 'CrTx', 'smartObjectMore']],
    [psTools[1], { layer_name: 'Fine detail', blend_if: [
      { channel: 'gray', this_layer: [0, 5, 132, 255], underlying: [8, 40, 150, 220] },
      { channel: 'red', this_layer: [0, 5, 132, 255], underlying: [8, 40, 150, 220] },
      { channel: 'green', this_layer: [0, 5, 132, 255], underlying: [8, 40, 150, 220] },
      { channel: 'blue', this_layer: [0, 5, 132, 255], underlying: [8, 40, 150, 220] },
    ], styles: {
      drop_shadow: shade, inner_shadow: shade, outer_glow: glow, inner_glow: glow,
      stroke: { color: [0, 0, 0], size: 2, position: 'inside' },
      bevel_emboss: { style: 'innerBevel', depth: 120, size: 10, angle: 90, altitude: 30,
        highlight_color: [250, 250, 250], highlight_opacity: 75, shadow_color: [0, 0, 0], shadow_opacity: 75 },
    } }, ['["SrcB", "Srcl", "SrcW", "Srcm"]', '["DstB", "Dstl", "DstW", "Dstt"]',
      'edit.putObject(c("T   "), c("Lyr "), fields)', 'readback.blend_ranges', 'Layer descriptor keys',
      'blendRange', 'layerEffects', 'frameFX', 'bevelEmboss']],
    [psTools[2], { masks: ['Lights_1', 'Lights_2', 'Lights_3', 'Darks_1', 'Darks_2', 'Darks_3', 'Midtones'],
      spot: { color: [12, 25, 100], solidity: 68 } }, ['applyImageEvent', 'SPOTCOLOR', 'Midtones']],
    [psTools[3], { path: { name: '轮廓', components: ['combine', 'subtract', 'intersect', 'exclude'].map(operation => ({
      operation, points: [{ anchor: [0, 0], right: [12, 4], smooth: true }, { anchor: [25, 10] }, { anchor: [4, 30] }],
    })) }, typography: { name: '标题', content: '竖排𠀀', font: 'ExampleCJK-Regular',
      direction: 'vertical', size_pt: 24, origin: [10, 10], width_px: 300, height_px: 75,
      ranges: [{ from: 0, to: 2, font: 'ExampleCJK-Bold', size_pt: 29 }],
    } }, ['pathComponent', 'SHAPEXOR', 'app.fonts', 'textStyleRange', 'unbounded_flow_bounds_px']],
    [psTools[4], { color_contract: printContract, operation: 'convert', icc_profile: 'Coated CMYK', proof_profile: 'Coated CMYK',
      print: { trim_width_mm: 210, trim_height_mm: 297 } }, ['convertProfile', 'proofSetup', 'CMYK', 'trim_width_mm',
      'getInteger(s("depth"))', '", expected=" + plan.color_contract.bit_depth', '", bpc=" + String(doc.bitsPerChannel)']],
  ];
  const daemonPath = join(temp, 'no-daemon');
  await psStdio(temp, daemonPath, async client => {
    const names = (await client.listTools()).tools.map(item => item.name);
    for (const name of psTools) assert.ok(names.includes(name), name);
    assert.ok(!names.includes('photoshop_execute_script'));
    for (const [index, [name, fields, fragments]] of plans.entries()) {
      const output_path = join(temp, 'out-' + index + '.psd');
      const answer = await invoke(client, name, { source_path: source, output_path, dry_run: true, ...fields });
      assert.equal(answer.dry_run, true);
      assert.equal(answer.validated_input.output_path, output_path);
      assert.equal(answer.generated_jsx_bytes, Buffer.byteLength(answer.generated_jsx));
      assert.match(answer.generated_jsx, /app\.activeDocument\.suspendHistory/);
      assert.doesNotThrow(() => new Script(answer.generated_jsx));
      for (const fragment of fragments) assert.ok(answer.generated_jsx.includes(fragment), fragment);
      if (name === psTools[1]) {
        assert(answer.generated_jsx.indexOf('setLayerProperty("layerEffects",effects)') <
          answer.generated_jsx.indexOf('applyBlendRanges();'));
      }
      assert.ok(answer.reopen_checks.length >= 2);
      await assert.rejects(access(output_path), { code: 'ENOENT' });
    }
    const blocked = await invoke(client, psTools[0], { source_path: source, output_path: alias, dry_run: true,
      layer_name: 'Layer', adjustments: { exposure: 1 } }, true);
    assert.equal(blocked.code, 'OUTPUT_ALIASES_SOURCE');
    const allowedInputs = { source_path: source, output_path: join(temp, 'rejected.psd'), dry_run: true,
      layer_name: 'Layer', adjustments: { exposure: 1 } };
    await invoke(client, psTools[0], { ...allowedInputs, script: 'app.quit()' }, true);
    await invoke(client, psTools[0], { ...allowedInputs, adjustments: { dehaze: 101 } }, true);
    await invoke(client, psTools[4], { source_path: source, output_path: join(temp, 'bad.exr'),
      format: 'exr', dry_run: true, color_contract: printContract }, true);
    const exr = await invoke(client, psTools[4], { source_path: source, output_path: join(temp, 'valid.exr'),
      format: 'exr', dry_run: true, color_contract: { ...printContract, reference_domain: 'scene_referred',
        primaries: 'aces_ap1', white_point: 'd60', transfer_function: 'linear', matrix_coefficients: 'rgb',
        bit_depth: 32, chroma_subsampling: 'rgb', icc_profile_sha256: null } });
    assert.match(exr.generated_jsx, /EXRf/);
    const daemon = await invoke(client, psTools[5], { dry_run: true, ensure_running: true });
    assert.equal(daemon.generated_jsx, null);
    const offline = await invoke(client, psTools[5], {}, true);
    assert.equal(offline.code, 'DAEMON_UNAVAILABLE');
    await assert.rejects(access(daemonPath), { code: 'ENOENT' });
  });
  assert.deepEqual(await readFile(source), bytes);
  await assert.rejects(access(join(temp, 'ps-transport')), { code: 'ENOENT' });
});

const lrTools = ['lightroom_xmp_sidecar', 'lightroom_verify_deliverable', 'lightroom_daemon_control'];
const lrEntry = join(root, 'scripts', 'lightroom-mcp-local.mjs');
const minimalXmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/">' +
  '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" ' +
  'xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" crs:ProcessVersion="15.4" crs:Exposure2012="0.00"/>' +
  '</rdf:RDF></x:xmpmeta>';

function srgbContract(hash) {
  return { ...printContract, primaries: 'bt709', white_point: 'd65', transfer_function: 'srgb',
    matrix_coefficients: 'rgb', bit_depth: 8, chroma_subsampling: 'rgb', icc_profile_sha256: hash };
}

async function finishDaemon(daemon, pid) {
  await daemon.shutdown();
  const expiry = Date.now() + 4000;
  while (Date.now() < expiry) {
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === 'ESRCH') return; throw error; }
    await pause(25);
  }
  assert.fail('Test daemon did not exit');
}

test('Lightroom stdio checks image bytes, ICC, DPI and ROI and reaches an independent daemon', async t => {
  const temp = await scratch(t);
  const state = join(temp, 'daemon');
  const daemon = await ensureDaemonRunning({ stateDir: state });
  const health = await daemon.health();
  try {
    assert.notEqual(health.pid, process.pid);
    const media = join(temp, 'photo.png');
    const print = join(temp, 'print-low-dpi.tiff');
    const digest = py(`
from hashlib import sha256
from PIL import Image, ImageCms
import sys
profile = ImageCms.ImageCmsProfile(ImageCms.createProfile('sRGB')).tobytes()
Image.new('RGB', (36, 28), (32, 96, 168)).save(sys.argv[1], dpi=(300, 300), icc_profile=profile)
Image.new('CMYK', (36, 28), (12, 40, 90, 8)).save(sys.argv[2], dpi=(96, 96))
print(sha256(profile).hexdigest())
`, [media, print]);
    const policy = join(temp, 'policy.json');
    const contract = join(temp, 'contract.json');
    await writeFile(policy, JSON.stringify({ name: 'web-srgb', media_kind: 'image', width: 36, height: 28, roi: [2, 3, 12, 10] }));
    await writeFile(contract, JSON.stringify(srgbContract(digest)));
    const source = join(temp, 'raw.xmp');
    await writeFile(source, minimalXmp);
    await writeFile(join(temp, 'raw.acr'), Buffer.from([0, 127, 255, 61]));
    const xmpOutput = join(temp, 'copy.xmp');
    await stdio([lrEntry], { LIGHTROOM_MCP_SKIP_UPSTREAM: '1', CREATIVE_HOST_DAEMON_STATE_DIR: state }, async client => {
      const names = (await client.listTools()).tools.map(item => item.name);
      assert.equal(names.length, 8);
      for (const name of lrTools) assert.ok(names.includes(name), name);
      const image = await invoke(client, lrTools[1], { media_path: media, policy_path: policy,
        color_contract_path: contract, roi_output: join(temp, 'roi.png') });
      assert.equal(image.passed, true);
      assert.equal(image.metrics.image.icc_profile_sha256, digest);
      assert.equal(image.metrics.image.roi.scale, 1);
      assert.ok(image.metrics.image.dpi.every(dpi => dpi >= 299.99));
      assert.equal(py('from PIL import Image; import sys; print(Image.open(sys.argv[1]).size)', [image.metrics.image.roi.path]), '(12, 10)');
      const negative = await invoke(client, lrTools[1], { media_path: print, profile: 'print-cmyk' }, true);
      assert.ok(negative.violations.some(issue => issue.code === 'PRINT_DPI_TOO_LOW'));
      assert.ok(negative.violations.some(issue => issue.code === 'ICC_PROFILE_MISSING'));
      const inspected = await invoke(client, lrTools[0], { action: 'inspect', source_path: source, require_acr: true });
      assert.deepEqual(inspected.process_versions, ['15.4']);
      assert.equal(inspected.acr_companions.length, 1);
      const patched = await invoke(client, lrTools[0], { action: 'patch-copy', source_path: source,
        output_path: xmpOutput, updates: { 'crs:Exposure2012': 0.625 }, require_acr: true });
      assert.equal(patched.output_acr.sha256, inspected.acr_companions[0].sha256);
      assert.equal(patched.camera_raw[0].Exposure2012, '0.625');
      assert.equal(await readFile(source, 'utf8'), minimalXmp);
      const status = await invoke(client, lrTools[2], {});
      assert.equal(status.health.pid, health.pid);
      const vram = await invoke(client, lrTools[2], { action: 'vram' });
      assert.ok(Object.hasOwn(vram.vram, 'probeStatus'));
      const claim = await invoke(client, lrTools[2], { action: 'claim_job', operation_key: 'phase2-lightroom-stdio' });
      assert.equal(claim.job.operation_key, 'phase2-lightroom-stdio');
      const read = await invoke(client, lrTools[2], { action: 'get_job', operation_key: 'phase2-lightroom-stdio' });
      assert.equal(read.job.id, claim.job.id);
      const again = await invoke(client, lrTools[2], { action: 'claim_job', operation_key: 'phase2-lightroom-stdio' });
      assert.equal(again.job.id, claim.job.id);
      assert.equal(again.reclaimed, true);
    });
    await psStdio(temp, state, async client => {
      const connected = await invoke(client, psTools[5], { action: 'health' });
      assert.equal(connected.health.pid, health.pid);
    });
    t.diagnostic('Pillow decoded RGB with embedded sRGB ICC, wrote 12×10 ROI at scale 1, and rejected the low-DPI CMYK sample.');
  } finally {
    await finishDaemon(daemon, health.pid);
  }
});

const luaModule = join(root, 'scripts', 'lightroom-plugin-ext', 'HandlerCreative15.lua');
const install = join(root, 'scripts', 'lightroom-plugin-ext', 'install-ext.mjs');
const methodNames = [
  'goToRemove', 'toggleReflectionRemoval', 'getReflectionRemovalPanelState', 'changeReflectionRemovalAmount', 'changeReflectionRemovalQuality',
  'detectDistractingPeople', 'applyRemovalOnDetectedDistractingPeople', 'addPointColorSwatch', 'selectPointColorSwatch',
  'updateSelectedPointColorSwatch', 'deletePointColorSwatch', 'getSelectedPointColorSwatchIndex', 'getSelectedLensBlurBokeh',
  'setLensBlurBokeh', 'intersectWithCurrentMask', 'duplicateAndInvertMask', 'toggleHideMask', 'gotoNextVariation',
  'gotoPreviousVariation', 'deleteSelectedVariation', 'editInPhotoshop', 'addAdjustmentChangeObserver',
  'addActivePhotoChangeObserver',
];

function installer(mode, target, success = true) {
  const call = spawnSync(process.execPath, [install, mode, '--plugin-dir', target],
    { cwd: root, encoding: 'utf8', windowsHide: true });
  assert.equal(call.status, success ? 0 : 1, call.stderr || call.error?.message);
  return success ? JSON.parse(call.stdout) : call.stderr;
}

const runLua = `
import importlib.util, os, pathlib, sys
extra = os.getenv("CREATIVE_PHASE2_LUA51_LIB")
if extra:
    sys.path.insert(0, extra)
if importlib.util.find_spec("lupa") is None:
    print("Lua 5.1 runtime unavailable")
    raise SystemExit(1 if extra else 0)
from lupa.lua51 import LuaRuntime, LUA_VERSION
assert LUA_VERSION == (5, 1)
lua = LuaRuntime(register_eval=False, register_builtins=False)
lua.globals().handler_source = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")
lua.globals().bridge_source = pathlib.Path(sys.argv[2]).read_text(encoding="utf-8")
lua.execute(r"""
local calls, handlers, major = {}, {}, 15
local p1 = { localIdentifier = 12 }
local p2 = { localIdentifier = 30 }
local p3 = { localIdentifier = 44 }
local current = p1
local catalog = {
  getPath = function() return "copy.lrcat" end,
  getTargetPhoto = function() return current end,
  getAllPhotos = function() return {p3, p1, p2} end,
  batchGetRawMetadata = function(_, photos)
    local result = {}
    for _, p in ipairs(photos) do
      result[p] = {lastEditTime=p.localIdentifier,uuid=tostring(p.localIdentifier)}
    end
    return result
  end,
}
local develop = {}
local removePending, removeReady, removeOpens = false, false, 0
develop.goToRemove = function()
  removePending, removeReady, removeOpens = true, false, removeOpens + 1
end
local needsRemove = {
  toggleReflectionRemoval=true, getReflectionRemovalPanelState=true, changeReflectionRemovalAmount=true,
  changeReflectionRemovalQuality=true, detectDistractingPeople=true, applyRemovalOnDetectedDistractingPeople=true,
}
for name in string.gmatch([[toggleReflectionRemoval getReflectionRemovalPanelState changeReflectionRemovalAmount
changeReflectionRemovalQuality detectDistractingPeople applyRemovalOnDetectedDistractingPeople addPointColorSwatch
selectPointColorSwatch updateSelectedPointColorSwatch deletePointColorSwatch getSelectedPointColorSwatchIndex
getSelectedLensBlurBokeh setLensBlurBokeh intersectWithCurrentMask duplicateAndInvertMask toggleHideMask
gotoNextVariation gotoPreviousVariation deleteSelectedVariation editInPhotoshop]], "%S+") do
  develop[name] = function(...)
    if needsRemove[name] then assert(removeReady, "Remove tool is not ready") end
    calls[name] = {...}
    if name == "getSelectedLensBlurBokeh" then return "Blade" end
    if name == "getSelectedPointColorSwatchIndex" then return 1 end
    return true
  end
end
local thread
develop.addAdjustmentChangeObserver = function(context, observer, callback) assert(context and observer); handlers.develop=callback end
local app = {
  versionTable=function() return {major=major,minor=0} end,
  activeCatalog=function() return catalog end,
  addActivePhotoChangeObserver=function(context, observer, callback) assert(context and observer); handlers.active=callback end
}
local modules = {
  LrApplication=app, LrDevelopController=develop, LrApplicationView={getCurrentModuleName=function() return "develop" end},
  LrDate={currentTime=function() return 100 end},
  LrTasks={pcall=pcall,sleep=function(seconds)
    if seconds ~= 0.3 then coroutine.yield(); return end
    assert(removePending, "goToRemove must precede the panel wait")
    removePending, removeReady = false, true
  end},
  LrFunctionContext={postAsyncTaskWithContext=function(_, fn)
    thread=coroutine.create(fn); local ok,err=coroutine.resume(thread,{}); assert(ok,err)
  end}
}
local env = {
  import=function(key) return assert(modules[key]) end,
  type=type, tostring=tostring, tonumber=tonumber, pairs=pairs, ipairs=ipairs, next=next, assert=assert,
  error=error, table=table, math=math, string=string
}
local moduleChunk=assert(loadstring(handler_source, "@HandlerCreative15.lua"))
setfenv(moduleChunk, env)
local module=moduleChunk()
local dispatcher=assert(loadstring(bridge_source,"@PluginInfoProvider.lua"))
setfenv(dispatcher,{require=function(name) assert(name=="HandlerCreative15"); return module end})
local d=dispatcher()
assert(d.legacy({}).ok)
assert(not pcall(d.lens_blur_bokeh,{photo_id="30",bokeh="Blade"}))
assert(d.lens_blur_bokeh({photo_id="12",bokeh="Blade"}).value=="Blade")
assert(calls.setLensBlurBokeh[1]=="Blade")
assert(d.ai_reflection_removal({photo_id="12",action="inspect"}).ok)
assert(d.ai_reflection_removal({photo_id="12",action="toggle",amount=-12,quality="best"}).ok)
assert(calls.toggleReflectionRemoval[1]==-12 and calls.toggleReflectionRemoval[2]=="best")
assert(d.ai_reflection_removal({photo_id="12",action="amount",amount=25}).ok)
assert(d.ai_reflection_removal({photo_id="12",action="quality",quality="preview"}).ok)
assert(not pcall(d.ai_reflection_removal,{photo_id="12",action="amount",amount=101}))
assert(d.ai_distracting_people({photo_id="12",action="detect"}).ok)
assert(d.ai_distracting_people({photo_id="12",action="apply"}).ok)
assert(removeOpens==6 and removeReady and not removePending)
assert(d.point_color_swatches({photo_id="12",action="add",for_masking=true,
  swatch={SrcHue=2,SrcSat=0.4,SrcLum=0.6}}).value==1)
assert(calls.addPointColorSwatch[2]==true)
assert(d.point_color_swatches({photo_id="12",action="select",index=2}).ok)
assert(d.point_color_swatches({photo_id="12",action="update",swatch={HueShift=0.5}}).ok)
assert(d.point_color_swatches({photo_id="12",action="delete",index=2}).ok)
assert(calls.deletePointColorSwatch[1]==false and calls.deletePointColorSwatch[2]==2)
assert(d.mask_boolean_ops({photo_id="12",action="intersect",mask_type="aiSelection",mask_subtype="subject"}).ok)
assert(calls.intersectWithCurrentMask[1]=="aiSelection")
assert(d.mask_boolean_ops({photo_id="12",action="duplicate_invert",mask_id="test",mask_param="mask"}).ok)
assert(d.mask_boolean_ops({photo_id="12",action="toggle_hide",mask_id="test"}).ok)
for _, act in ipairs({"next","previous","delete"}) do
  assert(d.removal_variation({photo_id="12",action=act}).ok)
end
assert(d.edit_in_photoshop({photo_id="12"}).ok)
local registered = d.register_change_observers({})
assert(registered.registered)
handlers.develop()
current=p2
handlers.active()
local observed=d.register_change_observers({action="status"})
assert(observed.generation==2 and observed.last_change.photo_id=="30")
local first=d.export_catalog_delta_index({since=10,limit=1})
assert(#first.rows==1 and first.rows[1].photo_id=="12" and first.next_after_id==12)
local second=d.export_catalog_delta_index({since=10,until_time=first.until_time,after_id=12,limit=4})
assert(#second.rows==2 and second.rows[1].photo_id=="30" and not second.next_after_id)
assert(not d.register_change_observers({action="stop"}).registered)
assert(coroutine.resume(thread))
assert(coroutine.status(thread)=="dead")
develop.detectDistractingPeople=function() error("injected SDK failure") end
local ok, failure=pcall(d.ai_distracting_people,{photo_id="30",action="detect"})
assert(not ok and string.find(failure,"injected SDK failure"))
major=14
assert(not pcall(d.export_catalog_delta_index,{}))
""")
print("Lua 5.1 sandbox dispatched all nine commands and verified errors, pagination and invalidation.")
`;

test('Lightroom 15 Lua sandbox contract and installer exact SHA-256 rollback', async t => {
  const temp = await scratch(t);
  const target = join(temp, 'Sandbox.lrplugin');
  await mkdir(target);
  const bridge = join(target, 'PluginInfoProvider.lua');
  const original = Buffer.from('-- 离线 bridge\r\nlocal DISPATCH = {\r\n  legacy = function() return {ok=true} end,\r\n}\r\nreturn DISPATCH\r\n');
  await writeFile(bridge, original);
  await writeFile(join(target, 'Info.lua'), 'return { LrSdkVersion = 15.0 }\n');
  const handler = await readFile(luaModule, 'utf8');
  assert.doesNotMatch(handler, /toggleHdrEditMode|performCommandID/);
  const evidence = JSON.parse(await readFile(join(root, 'runs', 'phase0-spikes-20261126', 'lightroom-15', 'spike-lightroom-15.json'), 'utf8'));
  for (const name of methodNames) {
    assert.equal(evidence.sdk_dump.modules.LrDevelopController[name] ?? evidence.sdk_dump.modules.LrApplication[name], 'function');
    assert.ok(handler.includes('"' + name + '"'), name);
  }
  const planned = installer('--dry-run', target);
  assert.equal(planned.original_sha256, sha(original));
  assert.deepEqual(await readFile(bridge), original);
  await assert.rejects(access(join(target, 'HandlerCreative15.lua')), { code: 'ENOENT' });
  const installed = installer('--install', target);
  assert.equal(installed.installed_sha256, sha(await readFile(bridge)));
  assert.equal(installed.handler_sha256, sha(await readFile(join(target, 'HandlerCreative15.lua'))));
  assert.equal(installer('--verify', target).installed_sha256, installed.installed_sha256);
  assert.match(installer('--install', target, false), /already exists/);
  const lua = py(runLua, [join(target, 'HandlerCreative15.lua'), bridge]);
  t.diagnostic(lua);
  const modified = await readFile(bridge);
  await writeFile(bridge, Buffer.concat([modified, Buffer.from('-- drift')]));
  assert.match(installer('--rollback', target, false), /hash changed/);
  await writeFile(bridge, modified);
  assert.equal(installer('--rollback', target).original_sha256, planned.original_sha256);
  assert.deepEqual(await readFile(bridge), original);
  await assert.rejects(access(join(target, '.creative15-backup')), { code: 'ENOENT' });
  await assert.rejects(access(join(target, 'HandlerCreative15.lua')), { code: 'ENOENT' });
});
