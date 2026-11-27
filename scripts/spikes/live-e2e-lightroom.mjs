import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { appPids, callTool, closeGui, createLiveDir, lightroomStdioArgs, offlineEnv, root,
  waitFor, windowsPowerShell, withMcp } from '../core/benchmark-mcp-surface.mjs';

const exec = promisify(execFile);
const exeDefault = 'C:/Program Files/Adobe/Adobe Lightroom Classic/Lightroom.exe';
const templateDefault = join(homedir(), 'Pictures', 'Lightroom', 'Lightroom Catalog.lrcat');
const pluginDefault = join(homedir(), 'AppData', 'Roaming', 'Adobe', 'Lightroom', 'Modules', 'LightroomMCP.lrplugin');
const modulePath = join(root, 'scripts/lightroom-plugin-ext/HandlerCreative15.lua');
const installer = join(root, 'scripts/lightroom-plugin-ext/install-ext.mjs');
const bundledPlugin = join(root, 'runtime/lightroom/LightroomMCP.lrplugin');
const standaloneDist = join(root, 'node_modules/@mskalski/lightroom-mcp/dist');
const distribution = existsSync(standaloneDist) ? standaloneDist : join(root, 'runtime/lightroom/node/node_modules/@mskalski/lightroom-mcp/dist');
const fixture = resolve(process.env.PHASE4_LIGHTROOM_FIXTURE ?? join(root, 'fixtures', '照片 [测试]', 'canon-eos450d.cr2'));
const requestPort = 58763;
const responsePort = 58764;
const bridgeName = 'PluginInfoProvider.lua';
const handlerName = 'HandlerCreative15.lua';
const commands = ['ai_reflection_removal', 'ai_distracting_people', 'point_color_swatches', 'lens_blur_bokeh',
  'mask_boolean_ops', 'removal_variation', 'edit_in_photoshop', 'export_catalog_delta_index', 'register_change_observers'];
const extensionChecks = ['ai_reflection_removal', 'point_color_swatches', 'lens_blur_bokeh',
  'export_catalog_delta_index', 'register_change_observers'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const hashFile = async path => hash(await readFile(path));
const samePath = (a, b) => typeof a === 'string' && resolve(a).toLowerCase() === resolve(b).toLowerCase();
const toLuaPath = path => JSON.stringify(path.replaceAll('\\', '/'));
const save = (path, data) => writeFile(path, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });

async function regularFile(path) {
  if (!(await lstat(path)).isFile()) throw new Error('Expected a regular file: ' + basename(path));
  return readFile(path);
}

async function handlerBytes() {
  const bytes = await regularFile(modulePath);
  const found = [...bytes.toString('utf8').matchAll(/^function M\.(\w+)\(params\)/gm)].map(match => match[1]).sort();
  if (found.join() !== [...commands].sort().join()) throw new Error('Lightroom extension exports changed');
  return bytes;
}

async function offlineInstallerPlan() {
  // Exercise the real installer on a copy of the bundled Lua plugin.
  const scratch = await mkdtemp(join(root, '.phase4-lrc-plan-'));
  try {
    const plugin = join(scratch, 'Specimen.lrplugin');
    await mkdir(plugin);
    await copyFile(join(bundledPlugin, 'Info.lua'), join(plugin, 'Info.lua'), constants.COPYFILE_EXCL);
    const bridge = join(plugin, bridgeName);
    await copyFile(join(bundledPlugin, bridgeName), bridge, constants.COPYFILE_EXCL);
    const stock = await regularFile(bridge);
    const before = hash(stock);
    const { stdout } = await exec(process.execPath, [installer, '--dry-run', '--plugin-dir', plugin],
      { cwd: root, env: offlineEnv(), timeout: 15000, windowsHide: true });
    const receipt = JSON.parse(stdout);
    if (!receipt.ok || receipt.original_sha256 !== before || receipt.handler_sha256 !== hash(await handlerBytes()) ||
        receipt.commands.join() !== commands.join() || before !== await hashFile(bridge) ||
        existsSync(join(plugin, handlerName)) || existsSync(join(plugin, '.creative15-backup'))) {
      throw new Error('The workspace installer dry-run altered its specimen or returned an unexpected plan');
    }
    const livePatch = patchedBridge(stock, scratch, join(scratch, 'offline.lrcat')).toString('utf8');
    if (!livePatch.includes('phase4_catalog_probe = phase4Catalog') ||
        commands.some(name => !livePatch.includes(name + ' = Creative15.' + name))) {
      throw new Error('The host overlay plan did not include its isolated catalog and extension dispatch');
    }
    return { ok: true, endpoint_count: receipt.commands.length, handler_sha256: receipt.handler_sha256,
      verified_live_overlay_on_bundled_plugin: true };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function patchedBridge(original, tokenRoot, catalog, reqPort = requestPort, resPort = responsePort) {
  const originalText = original.toString('utf8');
  const names = /^([ \t]*)local DISPATCH[ \t]*=[ \t]*\{[ \t]*(\r?\n)/gm;
  const tokenDir = /^local function tokenDir\(\)\r?\n[ \t]*return [^\r\n]+\r?\nend\r?$/gm;
  const readPortPrefs = /^local function readPortPrefs\(\)[\s\S]*?^end\r?$/gm;
  if (!Buffer.from(originalText).equals(original) || [...originalText.matchAll(names)].length !== 1 ||
      [...originalText.matchAll(tokenDir)].length !== 1 || originalText.includes('HandlerCreative15')) {
    throw new Error('Expected the stock plugin without a Creative15 overlay and with one local auth directory');
  }
  if (commands.some(name => new RegExp('^\\s*' + name + '\\s*=', 'm').test(originalText))) {
    throw new Error('The registered plugin already exports a Creative15 name');
  }
  const probe = [
    "local Creative15 = require 'HandlerCreative15'",
    "local phase4App = import 'LrApplication'",
    "local phase4View = import 'LrApplicationView'",
    "local phase4Tasks = import 'LrTasks'",
    'local function phase4Catalog(params)',
    '  local catalog = assert(phase4App.activeCatalog())',
    '  local normalize = function(value) return value:gsub(string.char(92), "/"):lower() end',
    '  assert(normalize(catalog:getPath()) == normalize(' + toLuaPath(catalog) + '), "Unexpected catalog")',
    '  if params.photo_id then',
    '    assert(#catalog:getAllPhotos() == 1, "Expected one isolated photo")',
    '    HandlerSelection.setSelection({ photo_ids = { params.photo_id } })',
    '    phase4View.switchToModule("develop")',
    '    local deadline = import("LrDate").currentTime() + 15',
    '    while phase4View.getCurrentModuleName() ~= "develop" and import("LrDate").currentTime() < deadline do phase4Tasks.sleep(0.1) end',
    '    assert(phase4View.getCurrentModuleName() == "develop", "Develop module did not open")',
    '  end',
    '  return { ok = true, path = catalog:getPath(), count = #catalog:getAllPhotos(), module = phase4View.getCurrentModuleName() }',
    'end',
  ];
  let patched = originalText.replace(tokenDir, (_match) =>
    'local function tokenDir()\n    return ' + toLuaPath(tokenRoot) + '\nend'
  );
  if (reqPort !== requestPort || resPort !== responsePort) {
    if ([...patched.matchAll(readPortPrefs)].length !== 1) {
      throw new Error('Expected one readPortPrefs declaration to override test ports');
    }
    patched = patched.replace(readPortPrefs, () =>
      'local function readPortPrefs()\n    return ' + reqPort + ', ' + resPort + '\nend'
    );
  }
  return Buffer.from(patched.replace(names, (match, indent, newline) =>
    probe.join(newline) + newline + match + indent + '    phase4_catalog_probe = phase4Catalog,' + newline +
    commands.map(name => indent + '    ' + name + ' = Creative15.' + name + ',').join(newline) + newline));
}

async function atomicReplace(target, bytes, expectedHash) {
  const stage = join(dirname(target), '.phase4-' + randomUUID() + '.swap');
  try {
    await writeFile(stage, bytes, { flag: 'wx' });
    if (await hashFile(target) !== expectedHash) throw new Error('Bridge changed before atomic publication');
    await rename(stage, target);
  } finally {
    await unlink(stage).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function attachSocket(port) {
  const socket = createConnection({ host: '127.0.0.1', port });
  await new Promise((done, fail) => {
    const timer = setTimeout(() => socket.destroy(new Error('Lightroom socket connect timed out')), 4000);
    socket.once('connect', () => { clearTimeout(timer); done(); });
    socket.once('error', error => { clearTimeout(timer); fail(error); });
  });
  return socket;
}

async function nativeExtension(tokenPath, visit, reqPort = requestPort, resPort = responsePort) {
  // Only the transport's normal auth reader receives the temporary plug-in
  // credential. The source host authentication file is never selected.
  const originalEnv = process.env.LIGHTROOM_MCP_TOKEN_PATH;
  process.env.LIGHTROOM_MCP_TOKEN_PATH = tokenPath;
  let requestSocket, responseSocket, lines;
  let current;
  try {
    const { readToken } = await import(pathToFileURL(join(distribution, 'token.js')));
    await waitFor(async () => {
      try { requestSocket = await attachSocket(reqPort); return true; }
      catch { return false; }
    }, 35000, 'Lightroom request port did not become ready', 400);
    await delay(1800);
    let closed = false;
    const attachResponse = async () => {
      await waitFor(async () => {
        try { responseSocket = await attachSocket(resPort); return true; }
        catch { return false; }
      }, 15000, 'Lightroom response port did not become ready', 400);
      lines?.close();
      lines = createInterface({ input: responseSocket, crlfDelay: Infinity });
      lines.on('line', line => current?.handleResponseLine(line));
      responseSocket.on('error', () => {
        if (!closed) setTimeout(() => { attachResponse().catch(() => {}); }, 400);
      });
      responseSocket.on('close', () => {
        if (!closed) setTimeout(() => { attachResponse().catch(() => {}); }, 400);
      });
    };
    await attachResponse();
    await delay(400);
    const { Dispatcher } = await import(pathToFileURL(join(distribution, 'dispatcher.js')));
    current = new Dispatcher({ send: message => {
      if (!requestSocket.writable) return false;
      requestSocket.write(message + '\n');
      return true;
    }, getToken: readToken, timeoutMs: 90000, actionTimeoutsMs: {}, log: () => {} });
    requestSocket.on('error', () => current.rejectPending('Lightroom request connection lost'));
    try {
      return await visit(async (name, args) => {
        const response = await current.call(name, args);
        if (response.error) throw new Error(String(response.error));
        return response.result;
      });
    } finally {
      closed = true;
    }
  } finally {
    current?.rejectPending('Lightroom native checks ended');
    lines?.close();
    requestSocket?.destroy();
    responseSocket?.destroy();
    if (originalEnv === undefined) delete process.env.LIGHTROOM_MCP_TOKEN_PATH;
    else process.env.LIGHTROOM_MCP_TOKEN_PATH = originalEnv;
  }
}

async function launch(exe, catalog) {
  if ((await appPids('Lightroom')).length) throw new Error('Lightroom.exe is already running');
  const proc = spawn(exe, [catalog], { cwd: dirname(exe), stdio: 'ignore', windowsHide: false });
  await new Promise((done, fail) => { proc.once('spawn', done); proc.once('error', fail); });
  return proc.pid;
}

async function closeLightroom(pid, catalog) {
  const lockFile = catalog ? catalog + '.lock' : null;
  const isGone = async () => (await appPids('Lightroom')).length === 0 && (!lockFile || !existsSync(lockFile));
  if (await isGone()) return;
  const deadline = Date.now() + 240000;
  let lastSignal = 0;
  let tick = 0;
  while (Date.now() < deadline) {
    if (await isGone()) {
      await delay(2000);
      if (await isGone()) return;
    }
    const pids = await appPids('Lightroom');
    if (pids.length && Date.now() - lastSignal >= 10000) {
      lastSignal = Date.now();
      tick += 1;
      const targets = pid && pids.includes(pid) ? [pid, ...pids.filter(p => p !== pid)] : pids;
      for (const p of targets) {
        if (tick % 2 === 1) {
          try {
            await windowsPowerShell(
              "$p = Get-Process -Id " + p + " -ErrorAction SilentlyContinue; if ($p -and ($p.ProcessName -eq 'Lightroom')) { $null = $p.CloseMainWindow() }"
            );
          } catch {}
        } else {
          try { await exec('taskkill.exe', ['/PID', String(p)], { windowsHide: true, timeout: 10000 }); } catch {}
        }
      }
    }
    await delay(1000);
  }
  const still = await appPids('Lightroom');
  if (still.length) {
    throw new Error('Lightroom did not exit within 240s: ' + still.join(','));
  }
  if (lockFile && existsSync(lockFile)) {
    await waitFor(() => !existsSync(lockFile), 15000, 'Lightroom catalog lock did not clear after exit', 500);
  }
  await delay(1500);
}

async function live({ exe, template, plugin, out, reqPort = requestPort, resPort = responsePort }) {
  if ((await appPids('Lightroom')).length) throw new Error('Lightroom.exe is already running');
  if (!plugin.toLowerCase().endsWith('.lrplugin') || !(await lstat(plugin)).isDirectory()) {
    throw new Error('Expected the registered Lightroom plug-in directory');
  }
  const bridge = join(plugin, bridgeName);
  const installed = join(plugin, handlerName);
  if (existsSync(installed)) throw new Error('The registered plugin already contains a Creative15 handler');
  await createLiveDir(out);
  const catalog = join(out, 'Phase 4 isolated.lrcat');
  const raw = join(out, basename(fixture));
  const tokenRoot = join(out, 'bridge-auth');
  const tokenPath = join(tokenRoot, 'lightroom-mcp', 'token');
  const output = join(out, 'export');
  const report = { app: 'lightroom', mode: 'live', isolated_catalog: catalog, ports: [reqPort, resPort], checks: {}, host_pids: [], passed: false };
  let original, originalHash, patchedHash, handlerHash, previousTemplate, previousRaw, previousCopy;
  let wroteBridge = false, wroteHandler = false, owned;
  const mcp = fn => withMcp({ command: process.execPath, args: lightroomStdioArgs, trackDescendants: true,
    env: { ...offlineEnv(), APPDATA: join(out, 'mcp-appdata'), LIGHTROOM_MCP_STATE_DIR: join(out, 'mcp-state'),
      LIGHTROOM_MCP_TOKEN_PATH: tokenPath, LIGHTROOM_MCP_REQUEST_PORT: String(reqPort),
      LIGHTROOM_MCP_RESPONSE_PORT: String(resPort), LIGHTROOM_MCP_TOOLSETS: 'all' } },
    ({ request }) => fn((name, args, timeout) => callTool(request, name, args, timeout)));
  const nativeProbe = fn => nativeExtension(tokenPath, fn, reqPort, resPort);
  try {
    previousRaw = await hashFile(fixture);
    previousTemplate = await hashFile(template);
    await copyFile(fixture, raw, constants.COPYFILE_EXCL);
    previousCopy = await hashFile(raw);
    if (previousCopy !== previousRaw) throw new Error('RAW copy SHA-256 mismatch');
    await copyFile(template, catalog, constants.COPYFILE_EXCL);
    if (await hashFile(catalog) !== previousTemplate) throw new Error('Catalog copy SHA-256 mismatch');
    await mkdir(output);
    original = await regularFile(bridge);
    originalHash = hash(original);
    const handler = await handlerBytes();
    handlerHash = hash(handler);
    const patch = patchedBridge(original, tokenRoot, catalog, reqPort, resPort);
    patchedHash = hash(patch);
    await writeFile(join(out, bridgeName + '.original'), original, { flag: 'wx' });
    await save(join(out, 'plugin-backup.json'), { original_sha256: originalHash, patched_sha256: patchedHash,
      handler_sha256: handlerHash });
    await writeFile(installed, handler, { flag: 'wx' });
    wroteHandler = true;
    await atomicReplace(bridge, patch, originalHash);
    wroteBridge = true;
    owned = await launch(exe, catalog);
    report.host_pids.push(owned);
    await waitFor(() => existsSync(tokenPath), 180000, 'Registered extension did not initialize');
    await delay(2500);
    const empty = await nativeProbe(invoke => invoke('phase4_catalog_probe', {}));
    if (!samePath(empty.path, catalog) || empty.count !== 0) throw new Error('Expected an empty isolated catalog');
    report.checks.empty_catalog = empty;

    let photo;
    const importedSession = await mcp(async invoke => {
      const imported = await invoke('import_photos', { source_path: raw }, 60000);
      if (imported.imported !== 1 || imported.complete === false) throw new Error('The isolated RAW did not import');
      const metadata = await invoke('get_photo_metadata', { photo_ids: [raw], sections: ['developSettings'] });
      photo = metadata.photos?.[0];
      const photoPath = photo?.path || photo?.filePath || photo?.file_path;
      if (photo?.id == null || !samePath(photoPath, raw)) throw new Error('Catalog RAW identity or path does not match');
      report.checks.import = imported;
      report.checks.metadata = { id: photo.id, path: photoPath, develop: photo.developSettings };
    });
    report.mcp_import = importedSession.process;

    const params = { catalog_path: empty.path, photo_id: String(photo.id) };
    await nativeProbe(async invoke => {
      const selection = await invoke('phase4_catalog_probe', { photo_id: String(photo.id) });
      if (!samePath(selection.path, catalog) || selection.count !== 1 || selection.module !== 'develop') {
        throw new Error('Develop selection check failed');
      }
      const calls = [
        ['ai_reflection_removal', { ...params, action: 'inspect' }],
        ['point_color_swatches', { ...params, action: 'selected' }],
        ['lens_blur_bokeh', params],
        ['export_catalog_delta_index', { catalog_path: empty.path, limit: 10 }],
        ['register_change_observers', { catalog_path: empty.path, action: 'register', ttl_seconds: 60 }],
      ];
      for (const [name, args] of calls) {
        try {
          const result = await invoke(name, args);
          if (!result?.ok) throw new Error('Missing native extension receipt');
          if (name === 'export_catalog_delta_index' &&
              !result.rows?.some(row => row.photo_id === String(photo.id) && samePath(row.path, raw))) {
            throw new Error('Delta index did not include the isolated RAW');
          }
          report.checks[name] = result;
        } catch (error) { report.checks[name] = { ok: false, error: error.message }; }
      }
      if (report.checks.register_change_observers?.ok) {
        report.checks.observers_stopped = await invoke('register_change_observers',
          { catalog_path: empty.path, action: 'stop' });
      }
    });
    await closeLightroom(owned, catalog);
    owned = null;
    await unlink(tokenPath);
    owned = await launch(exe, catalog);
    report.host_pids.push(owned);
    await waitFor(() => existsSync(tokenPath), 180000, 'Reopened catalog did not initialize');
    await delay(2500);
    const reopened = await nativeProbe(invoke => invoke('phase4_catalog_probe', {}));
    if (!samePath(reopened.path, catalog) || reopened.count !== 1) throw new Error('Reopened catalog identity or count differs');
    report.checks.catalog_reopened = reopened;

    const reopenedSession = await mcp(async invoke => {
      const readback = await invoke('get_photo_metadata', { photo_ids: [String(photo.id)], sections: ['developSettings'] });
      const current = readback.photos?.[0];
      if (String(current?.id) !== String(photo.id) || !samePath(current?.path || current?.filePath || current?.file_path, raw)) {
        throw new Error('Reopened catalog did not return the original imported photo ID and path');
      }
      report.checks.native_reopen = { ok: true, id: current.id };
      const sidecar = join(out, 'oracle.xmp');
      await writeFile(sidecar, '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF ' +
        'xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description ' +
        'xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" crs:ProcessVersion="15.4" ' +
        'crs:Exposure2012="0.00"/></rdf:RDF></x:xmpmeta>', { flag: 'wx' });
      const patched = join(out, 'oracle-edited.xmp');
      report.checks.xmp_inspect = await invoke('lightroom_xmp_sidecar', { action: 'inspect', source_path: sidecar, raw_path: raw });
      report.checks.xmp_patch = await invoke('lightroom_xmp_sidecar', { action: 'patch-copy', source_path: sidecar,
        output_path: patched, raw_path: raw, updates: { 'crs:Exposure2012': 0.4 } });
      const hdrCopy = join(out, 'oracle-hdr.xmp');
      report.checks.hdr_profiles = await invoke('lightroom_hdr_and_profiles', { mode: 'patch-copy',
        source_path: patched, output_path: hdrCopy, raw_path: raw, delivery_profile: 'hdr10-pq',
        color_contract: { reference_domain: 'display_referred', primaries: 'bt2020', white_point: 'd65',
          transfer_function: 'pq', matrix_coefficients: 'bt2020nc', code_range: 'legal', bit_depth: 10,
          chroma_subsampling: '4:2:0', alpha_mode: 'none', icc_profile_sha256: null, ocio_config_sha256: null,
          input_transform: null, output_transform: null, luts: [] },
        updates: { 'crs:HDREditMode': true, 'crs:HDRMaxValue': 4, 'crs:PresetAmount': 125 } });
      const exported = await invoke('export_photos', { photo_ids: [String(photo.id)], destination: output,
        format: 'jpeg', quality: 94, on_existing: 'rename' }, 120000);
      const files = (await readdir(output)).filter(path => /\.jpe?g$/i.test(path));
      if (exported.exported !== 1 || files.length !== 1) throw new Error('Expected one real Lightroom export');
      const media = join(output, files[0]);
      report.checks.export = { ...exported, sha256: await hashFile(media) };
      report.checks.verify_deliverable = await invoke('lightroom_verify_deliverable', { media_path: media, profile: 'web-srgb' });
      if (report.checks.verify_deliverable.passed !== true) throw new Error('The native JPEG did not pass physical verification');
    });
    report.mcp_reopen = reopenedSession.process;
    report.passed = extensionChecks.every(name => report.checks[name]?.ok === true);
  } catch (error) {
    report.error = error.message;
  } finally {
    try { await closeLightroom(owned, catalog); }
    catch (error) { report.shutdown_error = error.message; report.passed = false; }
    const cleanupErrors = [];
    if (wroteBridge) {
      try { await atomicReplace(bridge, original, patchedHash); }
      catch (error) { cleanupErrors.push(error.message); }
    }
    if (wroteHandler) {
      try {
        if (await hashFile(installed) !== handlerHash) throw new Error('The task-owned handler changed during the run');
        await unlink(installed);
      } catch (error) { cleanupErrors.push(error.message); }
    }
    const after = originalHash ? await hashFile(bridge).catch(() => null) : null;
    report.plugin_restore = { before_sha256: originalHash, after_sha256: after,
      exact: Boolean(after && after === originalHash && !existsSync(installed)), errors: cleanupErrors };
    await unlink(tokenPath).catch(error => { if (error.code !== 'ENOENT') cleanupErrors.push(error.message); });
    report.sources = { raw_before: previousRaw, raw_after: await hashFile(fixture).catch(() => null),
      copied_raw_before: previousCopy, copied_raw_after: await hashFile(raw).catch(() => null),
      template_before: previousTemplate, template_after: await hashFile(template).catch(() => null) };
    report.remaining_lightroom_pids = await appPids('Lightroom').catch(() => null);
    report.passed &&= report.plugin_restore.exact && !cleanupErrors.length && report.remaining_lightroom_pids?.length === 0 &&
      report.sources.raw_before === report.sources.raw_after && report.sources.copied_raw_before === report.sources.copied_raw_after &&
      report.sources.template_before === report.sources.template_after;
    await save(join(out, 'live-e2e-lightroom.json'), report);
  }
  return report.passed;
}

async function main() {
  const { values } = parseArgs({ options: { help: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
    'out-dir': { type: 'string' }, 'lightroom-exe': { type: 'string' }, 'plugin-dir': { type: 'string' },
    'template-catalog': { type: 'string' }, 'request-port': { type: 'string' }, 'response-port': { type: 'string' } } });
  if (values.help) {
    console.log('Usage: node live-e2e-lightroom.mjs [--dry-run] [--out-dir DIR] [--lightroom-exe FILE] [--template-catalog FILE] [--plugin-dir DIR] [--request-port N] [--response-port N]');
    return;
  }
  const exe = resolve(values['lightroom-exe'] ?? exeDefault);
  const template = resolve(values['template-catalog'] ?? templateDefault);
  const plugin = resolve(values['plugin-dir'] ?? pluginDefault);
  const out = resolve(values['out-dir'] ?? join(root, 'runs/phase4-live-e2e-20261126/lightroom'));
  const reqPort = values['request-port'] ? Number(values['request-port']) : requestPort;
  const resPort = values['response-port'] ? Number(values['response-port']) : responsePort;
  const dependencies = [exe, template, fixture, modulePath, installer, join(distribution, 'index.js'),
    join(distribution, 'dispatcher.js'), join(root, 'scripts/lightroom-mcp-local.mjs')];
  const missing = dependencies.filter(path => !existsSync(path));
  if (missing.length || !template.toLowerCase().endsWith('.lrcat') || !plugin.toLowerCase().endsWith('.lrplugin')) {
    throw new Error('Expected Lightroom dependencies and .lrcat/.lrplugin paths: ' + missing.join(', '));
  }
  if (values['dry-run']) {
    const copyPlan = await offlineInstallerPlan();
    console.log(JSON.stringify({ ok: true, app: 'lightroom', mode: 'dry-run', gui_started: false, out_dir: out,
      dependencies, isolated_catalog_template: template, configured_plugin_path: plugin, appdata_plugin_read: false,
      workspace_installer: copyPlan, extension_endpoints: commands, socket_order: [reqPort, 'delay', resPort],
      jobs: ['import', 'metadata', ...extensionChecks, 'xmp', 'hdr_profiles', 'catalog_reopen', 'export', 'verify', 'rollback'] }));
    return;
  }
  process.exitCode = await live({ exe, template, plugin, out, reqPort, resPort }) ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
