#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = path.join(root, 'node_modules', '@mskalski', 'lightroom-mcp');
const serverPath = path.join(pkg, 'dist', 'index.js');
const specPath = path.join(root, 'runtime', 'lightroom', 'server-edit.json');
const overlay = path.join(root, 'patches', 'lightroom-15.0');
const checksum = bytes => createHash('sha256').update(bytes).digest('hex');

async function atomicWrite(file, data) {
  const temp = file + '.' + process.pid + '.partial';
  await writeFile(temp, data, { flag: 'wx' });
  await rename(temp, file);
}

async function patchLocal(plugin, restore) {
  const manifest = JSON.parse(await readFile(path.join(overlay, 'checksums.json'), 'utf8'));
  const version = JSON.parse(await readFile(path.join(pkg, 'package.json'), 'utf8')).version;
  if (version !== manifest.upstreamVersion) throw new Error('Run npm ci for the pinned bridge');
  if (path.basename(plugin) !== 'LightroomMCP.lrplugin') throw new Error('Supply the exact existing LightroomMCP.lrplugin folder');
  const edits = [];
  for (const [name, hashes] of Object.entries(manifest.files)) {
    const file = path.join(plugin, name);
    const original = await readFile(path.join(pkg, 'LightroomMCP.lrplugin', name));
    const patched = await readFile(path.join(overlay, name));
    if (checksum(original) !== hashes.before || checksum(patched) !== hashes.after) {
      throw new Error('Pinned files changed on disk: ' + name);
    }
    edits.push({ file, ...hashes, data: restore ? original : patched });
  }
  const info = manifest.server;
  const serverText = await readFile(serverPath, 'utf8');
  const current = checksum(serverText);
  if (![info.before, info.after].includes(current)) throw new Error('Pinned MCP server source changed. Reinstall via npm ci.');
  const desired = restore ? info.before : info.after;
  const serverNext = current === desired ? serverText :
    restore ? serverText.replace(info.with, info.replace) : serverText.replace(info.replace, info.with);
  if (checksum(serverNext) !== desired) throw new Error('Server timeout patch content did not match');
  edits.push({ file: serverPath, before: info.before, after: info.after, data: serverNext });
  const snapshot = new Map();
  for (const item of edits) {
    const data = await readFile(item.file);
    if (![item.before, item.after].includes(checksum(data))) {
      throw new Error('File differs from both pinned versions: ' + item.file);
    }
    if (checksum(data) !== checksum(item.data)) snapshot.set(item.file, data);
  }
  const updated = [];
  try {
    for (const item of edits) {
      if (!snapshot.has(item.file)) continue;
      await atomicWrite(item.file, item.data);
      updated.push(item.file);
    }
  } catch (error) {
    for (const file of updated.reverse()) await atomicWrite(file, snapshot.get(file));
    throw error;
  }
  console.log(JSON.stringify({ mode: restore ? 'upstream' : 'lightroom-15.0', updated: updated.length }));
}

async function main() {
  const [action, target, ...extra] = process.argv.slice(2);
  if (!action || ['--help', '-h'].includes(action)) {
    console.log('Usage: node scripts/setup-local.mjs --configure | --apply-15.0 PLUGIN_DIR | --restore PLUGIN_DIR');
    return;
  }
  if (action === '--configure' && !target) {
    await readFile(serverPath);
    await mkdir(path.dirname(specPath), { recursive: true });
    await atomicWrite(specPath, JSON.stringify({
      command: process.execPath, args: [serverPath], cwd: root,
      env: { LIGHTROOM_MCP_TOOLSETS: 'develop,masks' },
    }, null, 2));
    console.log(specPath);
    return;
  }
  if (!target || extra.length || !['--apply-15.0', '--restore'].includes(action)) throw new Error('See --help');
  await patchLocal(path.resolve(target), action === '--restore');
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
