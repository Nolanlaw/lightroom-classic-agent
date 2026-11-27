import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '../runtime/photoshop/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../runtime/photoshop/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const entry = join(root, 'scripts', 'lightroom-mcp-local.mjs');
const recipes = [
  'lightroom_photo_triage', 'lightroom_batch_sync', 'lightroom_merge_photo_series',
  'lightroom_xmp_sidecar', 'lightroom_verify_deliverable', 'lightroom_daemon_control',
  'lightroom_hdr_and_profiles', 'lightroom_watch_and_print_handoff',
];
const python = join(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python312', 'python.exe');
const exec = promisify(execFile);

function runPython(input, args) {
  const result = spawnSync(python, ['-B', '-X', 'utf8', '-', ...args], { input, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout;
}

async function freePorts() {
  const sockets = [createServer(), createServer()];
  try {
    await Promise.all(sockets.map(server => new Promise((ok, fail) => {
      server.once('error', fail);
      server.listen(0, '127.0.0.1', ok);
    })));
    return sockets.map(server => String(server.address().port));
  } finally {
    await Promise.all(sockets.map(server => new Promise(ok => server.close(ok))));
  }
}

async function useServer(temp, skip, fn) {
  // Give the pinned upstream bridge a clean state, plugin directory, and
  // loopback endpoints so its startup cannot touch a live Lightroom session.
  const [request, response] = await freePorts();
  const env = {
    ...process.env, APPDATA: join(temp, 'appdata'), LIGHTROOM_MCP_STATE_DIR: join(temp, 'bridge'),
    LIGHTROOM_MCP_TOKEN_PATH: join(temp, 'isolated-plugin-token'),
    LIGHTROOM_MCP_REQUEST_PORT: request, LIGHTROOM_MCP_RESPONSE_PORT: response,
    LIGHTROOM_MCP_SKIP_UPSTREAM: skip ? '1' : '0',
  };
  delete env.LIGHTROOM_MCP_TOOLSETS;
  delete env.LIGHTROOM_MCP_READ_ONLY;
  const transport = new StdioClientTransport({
    command: process.execPath, args: [entry], cwd: root, env, stderr: 'pipe',
  });
  const client = new Client({ name: 'lightroom-phase0', version: '1' });
  const errors = [];
  let stderr = '';
  transport.stderr?.on('data', chunk => { stderr += chunk; });
  client.onerror = error => errors.push(error.message);
  try {
    await client.connect(transport, { timeout: 20000 });
    await fn(client);
    assert.deepEqual(errors, []);
  } catch (error) {
    throw new Error(`${error.message}\n${stderr}`, { cause: error });
  } finally {
    await client.close();
  }
}

test('Lightroom default stdio exposes all toolsets and runs triage and 16-bit fusion', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'lightroom-phase0-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const images = join(temp, 'photos');
  await mkdir(images);
  const inputs = [join(images, 'under.tiff'), join(images, 'normal.png'), join(images, 'over.tiff')];
  runPython(`
import numpy as np, sys, tifffile
from PIL import Image
y, x = np.mgrid[:64, :80]
base = np.stack([0.13 + x / 125, 0.1 + y / 105, 0.12 + (x + y) / 250], axis=-1)
for path, multiplier in zip(sys.argv[1:], (0.62, 1.0, 1.35)):
    pixels = np.clip(base * multiplier, 0, 1)
    if path.endswith(".tiff"):
        tifffile.imwrite(path, np.rint(pixels * 65535).astype(np.uint16), photometric="rgb")
    else:
        Image.fromarray(np.rint(pixels * 255).astype(np.uint8)).save(path)
`, inputs);
  const originals = await Promise.all(inputs.map(path => readFile(path)));
  await useServer(temp, false, async client => {
    const names = (await client.listTools()).tools.map(tool => tool.name);
    for (const name of ['list_masks', 'get_mask', 'create_mask', 'set_mask_adjustments', 'invert_mask',
      'combine_mask', 'apply_denoise', ...recipes]) assert.ok(names.includes(name), name);
    assert.equal(new Set(names).size, names.length);
    assert.equal(names.filter(name => !recipes.includes(name)).length, 72);
    assert.equal(recipes.length, 8);
    assert.equal(names.length, 80);
    const call = async (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 30000 });
    const triage = await call('lightroom_photo_triage', { images_dir: images, out_dir: join(temp, 'triage') });
    assert.equal(Boolean(triage.isError), false, JSON.stringify(triage));
    const { summary, report_path, markdown_path } = triage.structuredContent;
    assert.equal(summary.analyzed_valid_photos, 3);
    assert.equal(summary.total_input_records, 3);
    const report = JSON.parse(await readFile(report_path, 'utf8'));
    assert.deepEqual(report.summary, summary);
    assert.equal(report.photos.length, 3);
    await access(markdown_path);
    const output = join(temp, 'fused.tiff');
    const merged = await call('lightroom_merge_photo_series', { operation: 'exposure', output, inputs });
    assert.equal(Boolean(merged.isError), false, JSON.stringify(merged));
    assert.equal(merged.structuredContent.bits, 16);
    assert.equal(merged.structuredContent.inputs, 3);
    assert.equal(merged.structuredContent.file, output);
    const probe = JSON.parse(runPython(`
import json, numpy as np, sys, tifffile
pixels = tifffile.imread(sys.argv[1])
print(json.dumps({"type": str(pixels.dtype), "shape": pixels.shape, "range": int(np.ptp(pixels))}))
`, [output]));
    assert.equal(probe.type, 'uint16');
    assert.deepEqual(probe.shape, [64, 80, 3]);
    assert.ok(probe.range > 0);
    const overwrite = await call('lightroom_merge_photo_series', { operation: 'exposure', output: inputs[0], inputs });
    assert.equal(overwrite.isError, true);
    const noIcc = join(temp, 'require-icc.tiff');
    const icc = await call('lightroom_merge_photo_series', { operation: 'exposure', output: noIcc, inputs, require_icc: true });
    assert.equal(icc.isError, true);
    assert.match(icc.structuredContent.error, /Missing ICC profile/);
    await assert.rejects(access(noIcc), { code: 'ENOENT' });
    const batch = await call('lightroom_batch_sync', { input: inputs[0], out_dir: temp, timeout_ms: 329999 });
    assert.equal(batch.isError, true);
    t.diagnostic(`${names.length - recipes.length} upstream plus ${recipes.length} local tools, 3 triaged photos, uint16 TIFF ${probe.shape[1]}x${probe.shape[0]}`);
  });
  assert.deepEqual(await Promise.all(inputs.map(path => readFile(path))), originals);
});

test('Lightroom skip-upstream isolation and creative client timeout precedence', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'lightroom-phase0-local-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  await useServer(temp, true, async client => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), [...recipes].sort());
  });
  const spec = join(temp, 'stdio.json');
  const out = join(temp, 'call.json');
  await writeFile(spec, JSON.stringify({
    command: process.execPath, args: [entry], cwd: root, env: { LIGHTROOM_MCP_SKIP_UPSTREAM: '1' },
  }));
  const creative = join(root, 'scripts', 'creative-mcp.mjs');
  const legacy = await exec(process.execPath, [creative, spec, out], {
    cwd: root, windowsHide: true, env: { ...process.env, CREATIVE_MCP_TOOL_TIMEOUT_MS: '360000' },
  });
  assert.equal(JSON.parse(legacy.stdout).tools, 8);
  await assert.rejects(exec(process.execPath, [creative, spec, out], {
    cwd: root, windowsHide: true, env: { ...process.env, CREATIVE_MCP_TOOL_TIMEOUT_MS: 'invalid' },
  }), { code: 2 });
  const override = await exec(process.execPath, [creative, spec, out, '--timeout-ms', '1000'], {
    cwd: root, windowsHide: true, env: { ...process.env, CREATIVE_MCP_TOOL_TIMEOUT_MS: 'invalid' },
  });
  assert.equal(JSON.parse(override.stdout).tools, 8);
});
