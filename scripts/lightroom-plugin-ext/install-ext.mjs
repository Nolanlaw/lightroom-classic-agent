import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSafeNewOutput, writeNewFileExclusive } from '../daemon/file-guard.mjs';

const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const handlerName = 'HandlerCreative15.lua';
const bridgeName = 'PluginInfoProvider.lua';
const backupName = '.creative15-backup';
const source = new URL(handlerName, import.meta.url);
const functions = ['ai_reflection_removal', 'ai_distracting_people', 'point_color_swatches', 'lens_blur_bokeh',
  'mask_boolean_ops', 'removal_variation', 'edit_in_photoshop', 'export_catalog_delta_index', 'register_change_observers'];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const protectedRoots = new Set(['upstream', 'runtime', 'fixtures', 'runs', 'evidence', '.git', '.agents', '.codex']);

function absent(path) {
  try { lstatSync(path); return false; }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
}

function plainFile(path) {
  if (!lstatSync(path).isFile()) throw new Error('Expected a regular file: ' + basename(path));
  return readFileSync(path);
}

function extent(target, allowExternal = false) {
  const dir = resolve(target);
  if (!lstatSync(dir).isDirectory() || !/\.lrplugin$/i.test(dir)) {
    throw new Error('Supply a workspace .lrplugin copy');
  }
  const canonical = realpathSync(dir);
  const rel = relative(root, canonical);
  const first = rel.split(sep)[0].toLowerCase();
  if (!allowExternal && (!rel || rel.startsWith('..' + sep) || rel === '..' || isAbsolute(rel) || protectedRoots.has(first))) {
    throw new Error('The installer only updates a plugin copy within the writable workspace');
  }
  if (!lstatSync(join(canonical, 'Info.lua')).isFile()) throw new Error('The plugin copy has no Info.lua');
  const backup = join(canonical, backupName);
  return { dir: canonical, bridge: join(canonical, bridgeName), handler: join(canonical, handlerName),
    backup, original: join(backup, bridgeName), manifest: join(backup, 'manifest.json') };
}

function patchBridge(bytes) {
  const original = bytes.toString('utf8');
  if (!Buffer.from(original, 'utf8').equals(bytes)) throw new Error('The Lightroom bridge must be UTF-8');
  const anchor = /^([ \t]*)local DISPATCH[ \t]*=[ \t]*\{([ \t]*)(\r?\n)/gm;
  if ([...original.matchAll(anchor)].length !== 1 || original.includes('HandlerCreative15')) {
    throw new Error('Expected one unmodified Lightroom MCP DISPATCH declaration');
  }
  if (functions.some(name => new RegExp('^[ \\t]*' + name + '[ \\t]*=', 'm').test(original))) {
    throw new Error('A native bridge command would collide with a Phase 2 command');
  }
  return Buffer.from(original.replace(anchor, (match, indent, spaces, newline) =>
    indent + "local Creative15 = require 'HandlerCreative15'" + newline + match +
    functions.map(name => indent + '    ' + name + ' = Creative15.' + name + ',').join(newline) + newline), 'utf8');
}

function plan(paths) {
  assertSafeNewOutput([paths.bridge], paths.handler);
  if (!absent(paths.backup)) throw new Error('A Phase 2 backup already exists; verify or roll back it first');
  const original = plainFile(paths.bridge);
  const installed = patchBridge(original);
  const handler = readFileSync(source);
  const record = { schema: 'creative-lightroom-extension/v1', original_sha256: sha256(original),
    installed_sha256: sha256(installed), handler_sha256: sha256(handler), commands: functions };
  return { original, installed, handler, record };
}

function replaceChecked(path, bytes, expected, stageDirectory) {
  const stage = join(stageDirectory, '.swap-' + randomUUID());
  writeNewFileExclusive(stage, bytes);
  try {
    if (sha256(plainFile(path)) !== expected) throw new Error('Bridge file changed before publication');
    renameSync(stage, path);
  } finally {
    if (!absent(stage)) unlinkSync(stage);
  }
}

function installedState(paths) {
  if (!lstatSync(paths.backup).isDirectory()) throw new Error('Expected an ordinary backup directory');
  const record = JSON.parse(plainFile(paths.manifest).toString('utf8'));
  if (record.schema !== 'creative-lightroom-extension/v1' || JSON.stringify(record.commands) !== JSON.stringify(functions)) {
    throw new Error('Unrecognized Lightroom extension backup');
  }
  const original = plainFile(paths.original);
  if (sha256(original) !== record.original_sha256 ||
      sha256(patchBridge(original)) !== record.installed_sha256 ||
      sha256(plainFile(paths.bridge)) !== record.installed_sha256 ||
      sha256(plainFile(paths.handler)) !== record.handler_sha256) {
    throw new Error('Bridge, extension or backup hash changed; keep the copy for inspection');
  }
  return { record, original };
}

function run(mode, target, allowExternal = false) {
  const paths = extent(target, allowExternal);
  if (mode === '--dry-run' || mode === '--install') {
    const { original, installed, handler, record } = plan(paths);
    if (mode === '--install') {
      mkdirSync(paths.backup);
      let handlerCreated = false;
      let bridgePublished = false;
      try {
        writeNewFileExclusive(paths.original, original);
        writeNewFileExclusive(paths.manifest, JSON.stringify(record, null, 2) + '\n');
        writeNewFileExclusive(paths.handler, handler);
        handlerCreated = true;
        replaceChecked(paths.bridge, installed, record.original_sha256, paths.backup);
        bridgePublished = true;
        installedState(paths);
      } catch (error) {
        if (!bridgePublished) {
          if (handlerCreated && sha256(plainFile(paths.handler)) === record.handler_sha256) unlinkSync(paths.handler);
          if (!absent(paths.manifest)) unlinkSync(paths.manifest);
          if (!absent(paths.original)) unlinkSync(paths.original);
          rmdirSync(paths.backup);
        }
        throw error;
      }
    }
    return { ok: true, action: mode.slice(2), plugin_dir: paths.dir, ...record };
  }
  const { record, original } = installedState(paths);
  if (mode === '--rollback') {
    replaceChecked(paths.bridge, original, record.installed_sha256, paths.backup);
    if (sha256(plainFile(paths.bridge)) !== record.original_sha256) throw new Error('Rollback SHA-256 mismatch');
    unlinkSync(paths.handler);
    unlinkSync(paths.manifest);
    unlinkSync(paths.original);
    rmdirSync(paths.backup);
  }
  return { ok: true, action: mode.slice(2), plugin_dir: paths.dir, ...record };
}

try {
  const raw = process.argv.slice(2);
  const allowExternal = raw.includes('--allow-external');
  const filtered = raw.filter(arg => arg !== '--allow-external');
  const [mode, ...args] = filtered;
  const target = args.length === 2 && args[0] === '--plugin-dir' ? args[1] : args.length === 1 ? args[0] : null;
  if (!['--dry-run', '--install', '--rollback', '--verify'].includes(mode) || !target) {
    throw new Error('Usage: install-ext.mjs (--dry-run|--install|--verify|--rollback) --plugin-dir PATH [--allow-external]');
  }
  console.log(JSON.stringify(run(mode, target, allowExternal)));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
