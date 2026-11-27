import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, pbkdf2Sync, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  MESSAGE_TYPE_ERROR, MESSAGE_TYPE_ICC_PROFILE, MESSAGE_TYPE_JAVASCRIPT, MESSAGE_TYPE_JAVASCRIPT_S,
  MESSAGE_TYPE_KEEPALIVE, MESSAGE_TYPE_PIXMAP, PhotoshopCrypto, PhotoshopRemoteConnectionTransport,
  decodePhotoshopFrame, decodePixmap, encodePhotoshopFrame, tripleDesCbc,
} from '../scripts/photoshop-remote-transport.mjs';
import { PhotoshopTransportRouter } from '../scripts/photoshop-transport-router.mjs';
import {
  ColorPipelineContract, inspectCubeLut, verifyDeliverableColorTags, verifyDeliveryProfile,
} from '../scripts/core/color-pipeline-contract.mjs';
import {
  AssetLineageManifest, WorkOrderIR, buildWorkCopyDiff, verifySourceImmutability,
} from '../scripts/core/work-order-ir.mjs';
import { IncrementalCache, computeCacheKey } from '../scripts/core/incremental-cache.mjs';
import { loadScorecard, scorecardMarkdown, validateScorecard } from '../scripts/core/scorecard-48.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
const demoPassword = 'synthetic-password-for-transport-test';
const baseColor = {
  reference_domain: 'display_referred', primaries: 'bt709', white_point: 'd65', transfer_function: 'bt709',
  matrix_coefficients: 'bt709', code_range: 'legal', bit_depth: 10, chroma_subsampling: '4:2:0', alpha_mode: 'none',
  icc_profile_sha256: null, ocio_config_sha256: null, input_transform: null, output_transform: null, luts: [],
};

async function tempDirectory(t) {
  const root = await realpath(tmpdir());
  const directory = await mkdtemp(join(root, 'creative-kernel-'));
  t.after(async () => {
    const resolved = await realpath(directory);
    const child = relative(root, resolved);
    assert.ok(child && !isAbsolute(child) && !child.startsWith('..' + sep) && child.startsWith('creative-kernel-'));
    await rm(resolved, { recursive: true, force: true });
  });
  return directory;
}

test('both 3DES-CBC backends match the NIST four-block vector and Adobe framing', () => {
  const key = Buffer.from('0123456789abcdef23456789abcdef01456789abcdef0123', 'hex');
  const iv = Buffer.from('f69f2445df4f9b17', 'hex');
  const plain = Buffer.from('6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e51', 'hex');
  const expected = Buffer.from('2079c3d53aa763e193b79e2569ab5262516570481f25b50f73c0bda85c8e0da7', 'hex');
  for (const backend of ['auto', 'js']) {
    assert.deepEqual(tripleDesCbc(key, iv, plain, { padding: false, backend }), expected);
    assert.deepEqual(tripleDesCbc(key, iv, expected, { padding: false, decrypt: true, backend }), plain);
  }
  const fallback = new PhotoshopCrypto(demoPassword, { backend: 'js' });
  const auto = new PhotoshopCrypto(demoPassword);
  const payload = Buffer.from('app.name + " 中文"');
  const frame = encodePhotoshopFrame(fallback, 0x010203, MESSAGE_TYPE_JAVASCRIPT_S, payload);
  assert.deepEqual(frame, encodePhotoshopFrame(auto, 0x010203, MESSAGE_TYPE_JAVASCRIPT_S, payload));
  assert.deepEqual(decodePhotoshopFrame(auto, frame), { messageId: 0x010203, messageType: 10, payload });
  assert.equal(frame.readUInt32BE(), frame.length - 4);
  assert.equal(frame.readUInt32BE(4), 0);
  assert.throws(() => decodePhotoshopFrame(auto, frame.subarray(0, -1)), /frame length/);
  assert.throws(() => decodePixmap(Buffer.alloc(15)), /pixmap header/);
  assert.throws(() => new PhotoshopRemoteConnectionTransport({ password: demoPassword, host: '0.0.0.0' }), /127.0.0.1/);
});

async function generatorMock(port) {
  const key = pbkdf2Sync(demoPassword, 'Adobe Photoshop', 1000, 24, 'sha1');
  const iv = Buffer.from('000000005d260000', 'hex');
  const sockets = new Set();
  const seen = { connections: 0, keepalives: 0, scripts: [] };
  const pixelData = Buffer.from([0xfa, 0x10, 0x30, 0xff, 0x20, 0x40, 0x60, 0xff]);
  const pixelHeader = Buffer.from('01000000020000000100000008030408', 'hex');
  const profile = Buffer.concat([Buffer.from([0, 0, 0, 40]), Buffer.alloc(32), Buffer.from('acsp')]);
  const wrap = (id, type, data) => {
    const header = Buffer.alloc(12);
    header.writeUInt32BE(1);
    header.writeUInt32BE(id, 4);
    header.writeUInt32BE(type, 8);
    const cipher = createCipheriv('des-ede3-cbc', key, iv);
    const ciphered = Buffer.concat([cipher.update(Buffer.concat([header, Buffer.from(data)])), cipher.final()]);
    const framing = Buffer.alloc(8);
    framing.writeUInt32BE(ciphered.length + 4);
    return Buffer.concat([framing, ciphered]);
  };
  let failure;
  const server = createServer(socket => {
    seen.connections++;
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', error => { if (error.code !== 'ECONNRESET') failure ??= error; });
    let queued = Buffer.alloc(0);
    socket.on('data', chunk => {
      queued = Buffer.concat([queued, chunk]);
      try {
        while (queued.length >= 8 && queued.length >= queued.readUInt32BE() + 4) {
          const size = queued.readUInt32BE() + 4;
          assert.equal(queued.readUInt32BE(4), 0);
          const decipher = createDecipheriv('des-ede3-cbc', key, iv);
          const plain = Buffer.concat([decipher.update(queued.subarray(8, size)), decipher.final()]);
          queued = queued.subarray(size);
          assert.equal(plain.readUInt32BE(), 1);
          const id = plain.readUInt32BE(4);
          const type = plain.readUInt32BE(8);
          const script = plain.subarray(12).toString();
          if (type === MESSAGE_TYPE_KEEPALIVE) {
            assert.equal(script, '');
            seen.keepalives++;
            const response = wrap(id, MESSAGE_TYPE_JAVASCRIPT, 'Yep, still alive');
            socket.write(response.subarray(0, 3));
            socket.write(response.subarray(3));
            continue;
          }
          assert.ok([MESSAGE_TYPE_JAVASCRIPT, MESSAGE_TYPE_JAVASCRIPT_S].includes(type));
          seen.scripts.push({ type, script });
          if (script === 'drop once') {
            socket.destroy();
          } else if (script === 'timeout once') {
            // Do not acknowledge a write that might have happened.
          } else if (script === 'explicit error') {
            socket.write(wrap(id, MESSAGE_TYPE_ERROR, 'host exception'));
          } else if (script === 'assets') {
            socket.write(Buffer.concat([
              wrap(id + 1, MESSAGE_TYPE_JAVASCRIPT, '{"wrongId":true}'),
              wrap(id, MESSAGE_TYPE_JAVASCRIPT, '""'),
              wrap(id, MESSAGE_TYPE_ICC_PROFILE, profile),
              wrap(id, MESSAGE_TYPE_PIXMAP, Buffer.concat([pixelHeader, pixelData])),
              wrap(id, MESSAGE_TYPE_JAVASCRIPT, '{"bounds":[0,0,2,1]}'),
            ]));
          } else {
            socket.write(wrap(id, MESSAGE_TYPE_JAVASCRIPT, JSON.stringify({ script })));
          }
        }
      } catch (error) {
        failure ??= error;
        socket.destroy();
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port }, resolve);
  });
  return {
    seen, pixelData, profile, port: server.address().port,
    async close() {
      for (const client of sockets) client.destroy();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      if (failure) throw failure;
    },
  };
}

test('loopback 49494 preserves one encrypted connection, both engines, and asset frames', async () => {
  const mock = await generatorMock(49494);
  const remote = new PhotoshopRemoteConnectionTransport({ password: demoPassword, heartbeatMs: 60 });
  try {
    assert.equal(await remote.ensureConnection(), true);
    assert.deepEqual(await Promise.all([remote.execute('first', 1000), remote.execute('second', 1000, { sharedEngineSafe: false })]),
      [{ script: 'first' }, { script: 'second' }]);
    const result = await remote.executeWithAssets('assets', {
      expectIccProfile: true, acceptResult: value => Array.isArray(value?.bounds),
    });
    assert.deepEqual(result.result.bounds, [0, 0, 2, 1]);
    assert.equal(result.pixmap.rowBytes, 8);
    assert.deepEqual(result.pixmap.pixels, mock.pixelData);
    assert.deepEqual(result.iccProfile, mock.profile);
    assert.deepEqual(mock.seen.scripts.map(item => item.type), [10, 2, 10]);
    const deadline = performance.now() + 1500;
    while (mock.seen.keepalives < 2 && performance.now() < deadline) await delay(25);
    assert.ok(mock.seen.keepalives >= 2, 'idle protocol keepalive was received');
    assert.equal(mock.seen.connections, 1);
    await assert.rejects(remote.execute('timeout once', 55), {
      code: 'PS_REMOTE_OUTCOME_UNKNOWN', dispatched: true,
    });
    assert.equal(remote.pending.state, 'Unknown');
    await assert.rejects(remote.execute('blocked', 500), { code: 'PS_REMOTE_PENDING' });
    assert.equal(mock.seen.scripts.filter(item => item.script === 'timeout once').length, 1);
    assert.ok(!mock.seen.scripts.some(item => item.script === 'blocked'));
  } finally {
    remote.close();
    await mock.close();
  }
});

test('router prefers remote, falls back only before dispatch, and shares the JSX quarantine', async t => {
  const state = await tempDirectory(t);
  const mock = await generatorMock(0);
  let jsxWrites = 0;
  const jsxOptions = {
    state, mockRunning: true,
    async mockRunner({ receiptPath }) { jsxWrites++; await writeFile(receiptPath, '"native-jsx"'); },
  };
  const settings = { password: demoPassword, port: mock.port, jsxOptions, remoteOptions: { connectTimeoutMs: 400 } };
  const router = new PhotoshopTransportRouter(settings);
  const jsxOnly = new PhotoshopTransportRouter({ strategy: 'jsx_only', jsxOptions });
  try {
    assert.equal(await router.isRunning(), true);
    const receipt = await router.executeWithReceipt('healthy remote', 1200);
    assert.deepEqual(receipt.result, { script: 'healthy remote' });
    assert.equal(receipt.metadata.transportUsed, 'remote');
    assert.ok(receipt.metadata.latencyMs >= 0);
    assert.equal(router.lastReceipt, receipt.metadata);
    await assert.rejects(router.execute('explicit error', 1200), {
      code: 'PS_REMOTE_SCRIPT_ERROR', dispatched: true, outcomeKnown: true,
    });
    await assert.rejects(router.execute('drop once', 1200), { code: 'PS_REMOTE_OUTCOME_UNKNOWN', dispatched: true });
    const unknown = await router.inspectPending();
    assert.equal(unknown.pending.transportUsed, 'remote');
    assert.equal(unknown.receipt_ready, false);
    assert.equal((await router.reconcilePending({ consume: true })).consumed, false);
    await assert.rejects(jsxOnly.execute('no crossover edit', 1200), /prior execution is unknown/);
    assert.equal(jsxWrites, 0);
    assert.equal(mock.seen.scripts.filter(item => item.script === 'drop once').length, 1);
    const confirmed = await router.reconcilePending({
      consume: true, verifiedRequestId: unknown.pending.requestId, verifiedOutcome: { documentRevision: 'confirmed' },
    });
    assert.equal(confirmed.consumed, true);
    assert.equal(confirmed.pending, null);
    assert.deepEqual(await router.execute('after confirmed readback', 1200), { script: 'after confirmed readback' });
  } finally {
    router.close();
    jsxOnly.close();
    await mock.close();
  }
  try {
    assert.equal(await router.ensureConnection(), true);
    assert.equal(await router.execute('no listening remote', 1200), 'native-jsx');
    assert.equal((await router.inspectPending()).lastReceipt.transportUsed, 'jsx');
    const noCredential = new PhotoshopTransportRouter({ jsxOptions });
    assert.equal(await noCredential.execute('no credential', 1200), 'native-jsx');
    const remoteOnly = new PhotoshopTransportRouter({ ...settings, strategy: 'remote_only' });
    await assert.rejects(remoteOnly.execute('must use remote', 1200), { code: 'PS_REMOTE_UNAVAILABLE' });
    assert.equal(jsxWrites, 2);
  } finally {
    router.close();
  }
});

test('color contracts refuse unannotated LUTs, encoding mismatches and unauthorized collapse', async t => {
  const folder = await tempDirectory(t);
  const path = join(folder, 'example.cube');
  const bare = 'TITLE "Guessing is forbidden"\nLUT_3D_SIZE 2\n0 0 0\n';
  await writeFile(path, bare);
  const luts = [{ path, sha256: digest(bare), input_space: 'LogC', output_space: 'Rec.709' }];
  assert.equal(inspectCubeLut(path).status, 'UNKNOWN_SPACE');
  assert.throws(() => new ColorPipelineContract({ ...baseColor, luts }), { code: 'UNANNOTATED_LUT_FORBIDDEN' });
  const declared = '# INPUT_COLOR_SPACE: LogC\n# OUTPUT_SPACE = "Rec.709"\n' + bare;
  await writeFile(path, declared);
  luts[0].sha256 = digest(declared);
  assert.equal(new ColorPipelineContract({ ...baseColor, luts }).sha256.length, 64);
  const hdr = { ...baseColor, primaries: 'bt2020', transfer_function: 'pq', matrix_coefficients: 'bt2020nc' };
  const sdr = { ...baseColor, bit_depth: 8 };
  assert.equal(verifyDeliveryProfile(hdr, sdr, 'broadcast-rec709').passed, false);
  assert.deepEqual(verifyDeliveryProfile(hdr, sdr, 'broadcast-rec709').violations.map(issue => issue.code),
    ['BIT_DEPTH_DOWNGRADE_FORBIDDEN', 'GAMUT_CONVERSION_UNAUTHORIZED']);
  assert.equal(verifyDeliveryProfile(hdr, sdr, 'broadcast-rec709', {
    authorization: { bit_depth_reduction: true, gamut_conversion: true, reason: 'approved SDR copy' },
  }).passed, true);
  assert.throws(() => new ColorPipelineContract({ ...hdr, bit_depth: 8 }), { code: 'HDR_BIT_DEPTH_INSUFFICIENT' });
  assert.throws(() => new ColorPipelineContract({ ...baseColor, transfer_function: 'pq' }), { code: 'COLOR_ENCODING_MISMATCH' });
  assert.throws(() => new ColorPipelineContract({ ...hdr, transfer_function: 'bt709' }), { code: 'COLOR_ENCODING_MISMATCH' });
  const stream = { color_primaries: 9, color_transfer: 16, color_space: 9, color_range: 0, pix_fmt: 'yuv420p10le' };
  assert.equal(verifyDeliverableColorTags(stream, hdr).passed, true);
  assert.equal(verifyDeliverableColorTags({ ...stream, bits_per_raw_sample: '8' }, hdr).violations[0].code, 'COLOR_BIT_DEPTH_MISMATCH');
});

test('IR binds host-native payloads and manifest reports changed immutable sources', async t => {
  const baseDir = await tempDirectory(t);
  const spec = {
    schema: 'creative-work-order/v1', work_order_id: 'stage-shot', operation_key: 'project-11:shot:2',
    host_app: 'cross_app', precondition_revision: 'rev-before-edit', color_contract: baseColor,
    steps: [
      { step_id: 'layers', host_app: 'photoshop', payload: { kind: 'jsx', script: 'app.name' } },
      { step_id: 'grade', host_app: 'lightroom', payload: { kind: 'lr_sdk', module: 'LrDevelopController', method: 'getValue', args: ['Exposure'] } },
      { step_id: 'timeline', host_app: 'resolve', payload: { kind: 'resolve_api', object_type: 'Timeline', method: 'GetName', args: [] } },
    ],
    verification_profile: 'reopen+qc', delivery_targets: [{ path: 'delivery.mp4', profile: 'broadcast-rec709' }],
  };
  const order = new WorkOrderIR(spec);
  assert.equal(new WorkOrderIR(Object.fromEntries(Object.entries(spec).reverse())).digest, order.digest);
  assert.equal(WorkOrderIR.validate({ ...spec, host_app: 'resolve' }).passed, false);
  const steps = structuredClone(spec.steps);
  steps[1].payload.args = 'Exposure';
  assert.equal(WorkOrderIR.validate({ ...spec, steps }).violations[0].code, 'INVALID_NATIVE_PAYLOAD_FIELD');
  await writeFile(join(baseDir, 'source.raw'), 'source');
  const assetSpec = {
    source_hashes: { 'source.raw': digest('source') }, work_order_digest: order.digest,
    derived_hashes: { 'work-copy.psd': digest('edited') },
    host_revision: { host_app: 'photoshop', software_version: '26.8.0', plugin_fingerprint: digest('plugin'),
      patch_fingerprint: digest('patch'), host_uid: 'source-document-42' },
  };
  const manifest = new AssetLineageManifest(assetSpec, { baseDir });
  assert.equal(verifySourceImmutability(manifest, { baseDir }).passed, true);
  assert.equal(AssetLineageManifest.validate({ ...assetSpec, derived_hashes: { './source.raw': digest('copy') } },
    { baseDir }).violations[0].code, 'ASSET_PATH_REUSED');
  const diff = buildWorkCopyDiff({ 'layer/1': { opacity: 90, legacy: true } }, { 'layer/1': { opacity: 95, name: 'subject' } });
  assert.notEqual(diff.before_digest, diff.after_digest);
  assert.deepEqual(diff.changes, [
    { op: 'remove', path: '/layer~11/legacy', before: true },
    { op: 'add', path: '/layer~11/name', value: 'subject' },
    { op: 'replace', path: '/layer~11/opacity', before: 90, value: 95 },
  ]);
  await writeFile(join(baseDir, 'source.raw'), 'mutated');
  assert.equal(verifySourceImmutability(manifest, { baseDir }).violations[0].code, 'SOURCE_HASH_MISMATCH');
  assert.equal(order.value.steps[0].payload.script, 'app.name');
});

test('SQLite cache validates bytes, serializes LRU, protects pins and recovers interrupted files', async t => {
  const rootDir = await tempDirectory(t);
  const base = { artifactKind: 'matte', inputHashes: [digest('source')], algorithmVersion: '1',
    modelVersion: 'sam2.1', decoderVersion: 'ffmpeg-9', frameRange: [0, 1], colorContractHash: digest('color'),
    cropBox: [0, 0, 100, 100], extraParams: { a: 1, b: 2 } };
  assert.equal(computeCacheKey(base), computeCacheKey({ ...base, extraParams: { b: 2, a: 1 } }));
  assert.notEqual(computeCacheKey(base), computeCacheKey({ ...base, modelVersion: 'sam3' }));
  assert.notEqual(computeCacheKey(base), computeCacheKey({ ...base, frameRange: [0, 2] }));
  const key = letter => computeCacheKey({ ...base, extraParams: { letter } });
  const [a, b, c, d, e, orphan] = [...'abcdeX'].map(key);
  let cache = new IncrementalCache({ rootDir, maxBytes: 9 });
  try {
    assert.equal(cache.get(a), null);
    const aEntry = cache.put(a, Buffer.from('aaa'), { stable: true });
    const input = join(rootDir, 'payload.tmp');
    await writeFile(input, 'bbb');
    cache.put(b, input);
    cache.put(c, Buffer.from('ccc'));
    assert.equal(cache.pin(a, 'running'), true);
    assert.equal(await readFile(cache.get(b).path, 'utf8'), 'bbb');
    const dEntry = cache.put(d, Buffer.from('ddd'));
    assert.equal(cache.get(c), null);
    assert.equal(cache.get(a).sha256, aEntry.sha256);
    assert.throws(() => cache.put(a, Buffer.from('ABC')), { code: 'CACHE_KEY_COLLISION' });
    assert.equal(cache.pin(b, 'running'), true);
    assert.equal(cache.pin(d, 'running'), true);
    assert.throws(() => cache.put(e, Buffer.from('eee')), { code: 'CACHE_QUOTA_PINNED' });
    assert.equal(cache.get(a).meta.stable, true);
    assert.equal(cache.unpin(a, 'wrong job'), false);
    assert.equal(cache.unpin(a, 'running'), true);
    const eEntry = cache.put(e, Buffer.from('eee'));
    assert.equal(cache.get(a), null);
    await writeFile(eEntry.path, 'bad');
    assert.equal(cache.get(e), null);
    await assert.rejects(readFile(eEntry.path), { code: 'ENOENT' });
    assert.equal(cache.put(e, Buffer.from('eee')).sha256, digest('eee'));
    cache.close();
    cache = null;
    const retired = dEntry.path + '.' + randomUUID() + '.retired';
    await rename(dEntry.path, retired);
    const extra = join(rootDir, 'objects', orphan.slice(0, 2), orphan.slice(2) + '.blob');
    await mkdir(dirname(extra), { recursive: true });
    await writeFile(extra, 'orphaned!');
    cache = new IncrementalCache({ rootDir, maxBytes: 9 });
    assert.equal(await readFile(cache.get(d).path, 'utf8'), 'ddd');
    await assert.rejects(readFile(extra), { code: 'ENOENT' });
    assert.equal(cache.unpin(d, 'running'), true, 'pin survives a separate SQLite open');
  } finally {
    cache?.close();
  }
});

test('scorecard CLI validates all 48 rows and named evidence, and reports both formats', () => {
  const script = fileURLToPath(new URL('../scripts/core/scorecard-48.mjs', import.meta.url));
  const invoke = flag => execFileSync(process.execPath, [script, flag], { encoding: 'utf8', windowsHide: true });
  const validation = JSON.parse(invoke('--validate'));
  assert.equal(validation.passed, true, JSON.stringify(validation.violations));
  assert.equal(validation.total, 48);
  assert.equal(Object.values(validation.status_counts).reduce((a, b) => a + b), 48);
  const report = JSON.parse(invoke('--json'));
  const r16 = report.work_orders.find(row => row.id === 'R16');
  assert.equal(r16.status, 'verified_mcp');
  assert.ok(Number.isFinite(r16.p95_ms) && r16.p95_ms > 0 && r16.latency?.samples_ms?.length >= 2);
  assert.equal(validation.status_counts.planned, 0);
  const md = scorecardMarkdown();
  assert.equal(md, invoke('--markdown'));
  assert.equal(md.split('\n').filter(line => /^\| [PLR]\d{2} /.test(line)).length, 48);
  const bad = loadScorecard();
  bad.work_orders[1].id = 'P01';
  bad.work_orders[0].evidence[0].path = 'tests/absent-oracle-receipt.unused';
  assert.ok(validateScorecard(bad).violations.some(item => item.code === 'INVALID_EVIDENCE_FILE'));
  assert.ok(validateScorecard(bad).violations.some(item => item.code === 'DUPLICATE_WORK_ORDER_ID'));
});
