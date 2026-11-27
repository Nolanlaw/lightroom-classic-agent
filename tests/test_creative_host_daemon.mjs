import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { CHAOS_SCENARIOS, withChaosDirectory } from '../scripts/daemon/chaos-suite.mjs';
import { startCreativeHostDaemon } from '../scripts/daemon/creative-host-daemon.mjs';
import { DaemonClient, ensureDaemonRunning } from '../scripts/daemon/daemon-client.mjs';
import { assertSafeNewOutput } from '../scripts/daemon/file-guard.mjs';

const memory = () => ({ totalMiB: 8_192, usedMiB: 3_192, freeMiB: 5_000 });

async function withService(run, executors) {
  return withChaosDirectory(async ({ stateDir }) => {
    const daemon = await startCreativeHostDaemon({ stateDir, probeGpuMemory: memory, executors });
    try {
      return await run(new DaemonClient(daemon.state), daemon.state, stateDir);
    } finally {
      await daemon.close();
    }
  });
}

function callHealth(state, headers) {
  return new Promise((done, reject) => {
    const request = httpRequest({
      host: '127.0.0.1', port: state.port, path: '/health', headers, signal: AbortSignal.timeout(3_000),
    }, response => {
      response.resume();
      response.once('error', reject);
      response.once('end', () => done(response.statusCode));
    });
    request.once('error', reject);
    request.end();
  });
}

test('the output guard rejects a junction leading outside the allowed root', () => (
  withChaosDirectory(({ root }) => {
    const allowed = join(root, 'allowed');
    const outside = join(root, 'outside');
    mkdirSync(allowed);
    mkdirSync(outside);
    symlinkSync(outside, join(allowed, 'redirect'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(
      () => assertSafeNewOutput([], join(allowed, 'redirect', 'new.psd'), { allowedOutputRoots: [allowed] }),
      { code: 'OUTPUT_OUTSIDE_ROOT' },
    );
  })
));

test('loopback authentication, host validation, and request schemas protect the API', () => (
  withService(async (client, state, stateDir) => {
    assert.equal(await callHealth(state, {}), 401);
    assert.equal(await callHealth(state, { Authorization: 'Bearer ' + 'a'.repeat(64) }), 401);
    assert.equal(await callHealth(state, { Host: 'rebind.invalid', Authorization: 'Bearer ' + state.token }), 403);
    assert.equal((await (await ensureDaemonRunning({ stateDir })).health()).pid, process.pid);
    await assert.rejects(client.submitOrReclaimJob({ mode: 'write' }), { status: 400, code: 'INVALID_REQUEST' });
    await assert.rejects(client.submitOrReclaimJob({ operation_key: 'unexpected', command: 'anything' }), { status: 400 });
    await assert.rejects(client.submitOrReclaimJob({ operation_key: 'arbitrary-executor', executor: 'toString' }), { status: 400 });
    await assert.rejects(client.submitOrReclaimJob({ operation_key: 'missing-estimate', gpuTier: 'heavy' }), { status: 400 });
    await assert.rejects(client.submitOrReclaimJob({ operation_key: 'fractional-timeout', timeoutMs: 1.5 }), { status: 400 });
    await assert.rejects(client.requestVramLease({ leaseId: 'anything', ttlMs: 100 }), { status: 400 });
    assert.equal(Object.values((await client.health()).jobs).reduce((sum, count) => sum + count, 0), 0);
    const key = 'batch/work copy 一';
    const first = await client.submitOrReclaimJob({ operation_key: key, payload: { result: 8 } });
    const duplicate = await client.submitOrReclaimJob({ operation_key: key, payload: { result: 16 } });
    assert.equal(duplicate.reclaimed, true);
    assert.equal(duplicate.job.id, first.job.id);
    assert.equal((await client.getJobByKey(key)).id, first.job.id);
    assert.equal((await client.waitForJob(first.job.id)).result, 8);
  })
));

test('the host actor overlaps reads, orders writers, and safely removes cancelled work', () => (
  withService(async client => {
    const host = { windowsSession: 'Console', hostApp: 'Lightroom', hostInstanceKey: 'catalog' };
    const submit = async (key, mode) => (await client.submitOrReclaimJob({
      ...host, operation_key: key, executor: 'external', mode,
    })).job;
    const dispatched = job => client.waitForJob(job.id, { states: ['Dispatched'], timeoutMs: 3_000 });
    const complete = job => client.transitionJob(job.id, { state: 'Landed', receipt: { complete: true } });
    const [readerA, readerB] = await Promise.all([submit('readerA', 'read'), submit('readerB', 'read')]);
    await Promise.all([dispatched(readerA), dispatched(readerB)]);
    assert.deepEqual((await client.health()).actors[0].active.map(entry => entry.mode), ['read', 'read']);
    const writerA = await submit('writerA', 'write');
    const writerB = await submit('writerB', 'write');
    const cancelled = await submit('queued-cancel', 'write');
    const waitingReader = await submit('readerC', 'read');
    assert.deepEqual([writerA, writerB, cancelled, waitingReader].map(job => job.state), Array(4).fill('Queued'));
    assert.equal((await client.cancelJob(cancelled.id)).state, 'Cancelled');
    await complete(readerA);
    assert.equal((await client.getJob(writerA.id)).state, 'Queued');
    await complete(readerB);
    await dispatched(writerA);
    assert.equal((await client.getJob(writerB.id)).state, 'Queued');
    assert.equal((await client.getJob(waitingReader.id)).state, 'Queued');
    await complete(writerA);
    await dispatched(writerB);
    assert.equal((await client.getJob(waitingReader.id)).state, 'Queued');
    await complete(writerB);
    await dispatched(waitingReader);
    await complete(waitingReader);
    const { job: running } = await client.submitOrReclaimJob({
      operation_key: 'active-cancel', executor: 'delayed', payload: { delayMs: 3_000 },
    });
    await dispatched(running);
    await client.cancelJob(running.id);
    assert.equal((await client.waitForJob(running.id)).state, 'Cancelled');
  })
));

test('an unexpired standalone GPU lease still blocks a replacement service', () => (
  withChaosDirectory(async ({ stateDir }) => {
    const first = await startCreativeHostDaemon({ stateDir, probeGpuMemory: memory });
    let held;
    try {
      held = await new DaemonClient(first.state).requestVramLease({ estimatedVramMiB: 1_000, ttlMs: 5_000 });
      assert.equal(held.decision, 'granted');
    } finally {
      await first.close();
    }
    const second = await startCreativeHostDaemon({ stateDir, probeGpuMemory: memory });
    try {
      const client = new DaemonClient(second.state);
      const health = await client.health();
      assert.equal(health.vram.lease?.leaseId, held.leaseId);
      const contender = await client.requestVramLease({ estimatedVramMiB: 1_000 });
      assert.equal(contender.decision, 'queued_for_vram');
      await client.releaseVramLease(held.leaseId);
      assert.equal((await client.requestVramLease({ leaseId: contender.leaseId })).decision, 'granted');
      await client.releaseVramLease(contender.leaseId);
    } finally {
      await second.close();
    }
  })
));

const chaosDescriptions = {
  C1: 'a replacement client reclaims the only execution after SIGKILL',
  C2: 'a replacement daemon reconciles the persistent host receipt after SIGKILL',
  C3: 'a human edit reaches the last-moment guard as HTTP 409 with unchanged target bytes',
  C4: 'a timed-out host keeps its window and reconciles the late result once',
  C5: 'NTFS aliases are blocked and heavy GPU leases serialize with TTL recovery',
};

for (const [id, run] of Object.entries(CHAOS_SCENARIOS)) {
  test(id + ' ' + chaosDescriptions[id], async () => { await run(); });
}
