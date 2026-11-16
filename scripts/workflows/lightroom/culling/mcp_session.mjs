import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const DEFAULT_SDK_ESM_DIR = path.resolve(path.dirname(require.resolve('@modelcontextprotocol/sdk/client/index.js')), '../../esm');
export const DEFAULT_SERVER_JSON = fileURLToPath(new URL('../../../../runtime/lightroom/server-edit.json', import.meta.url));

export const DEFAULT_TIMEOUT_MS = 60_000;
export const LONG_RUNNING_TIMEOUT_MS = 330_000;
export const MAX_METADATA_BATCH = 100;
export const MAX_VIRTUAL_COPY_BATCH = 25;
export const MAX_PREVIEW_BATCH = 20;
export const MAX_DENOISE_BATCH = 100;
export const MAX_AI_METADATA_BATCH = 1000;

export const LONG_RUNNING_ACTIONS = new Set([
  'set_process_version',
  'export_photos',
  'import_photos',
  'apply_denoise',
  'create_mask_batch',
  'reset_develop_adjustments',
  'match_photo_style',
  'apply_develop_preset',
  'apply_auto_adjustments',
]);

async function loadMcpSdk(sdkEsmDir = process.env.MCP_SDK_ESM_DIR || DEFAULT_SDK_ESM_DIR) {
  const clientUrl = pathToFileURL(path.join(sdkEsmDir, 'client/index.js')).href;
  const stdioUrl = pathToFileURL(path.join(sdkEsmDir, 'client/stdio.js')).href;
  const inMemoryUrl = pathToFileURL(path.join(sdkEsmDir, 'inMemory.js')).href;
  const [{ Client }, { StdioClientTransport }, { InMemoryTransport }] = await Promise.all([
    import(clientUrl),
    import(stdioUrl),
    import(inMemoryUrl),
  ]);
  return { Client, StdioClientTransport, InMemoryTransport };
}

export async function loadServerLaunchConfig(serverJsonPath) {
  const raw = JSON.parse(await fs.readFile(serverJsonPath, 'utf8'));
  const entry = raw?.mcpServers?.lightroom ?? raw?.lightroom ?? raw;
  if (!entry || typeof entry.command !== 'string' || !entry.command.trim()) {
    throw new Error(`Invalid Lightroom MCP server config in ${serverJsonPath}`);
  }
  return {
    command: entry.command,
    args: Array.isArray(entry.args) ? entry.args.map(String) : [],
    env: entry.env && typeof entry.env === 'object' ? { ...entry.env } : {},
  };
}

export function chunkArray(items, chunkSize) {
  if (!Array.isArray(items) || items.length === 0) return [];
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new Error(`Invalid chunkSize: ${chunkSize}`);
  }
  const chunks = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

export function extractToolPayload(result, toolName) {
  if (!result || typeof result !== 'object') {
    throw new Error(`Empty MCP response for ${toolName}`);
  }
  if (result.structuredContent !== undefined) {
    if (result.isError) {
      const msg =
        result.structuredContent?.error ||
        result.structuredContent?.message ||
        JSON.stringify(result.structuredContent);
      const err = new Error(`${toolName} failed: ${msg}`);
      err.toolName = toolName;
      err.payload = result.structuredContent;
      throw err;
    }
    return result.structuredContent;
  }

  const texts = (Array.isArray(result.content) ? result.content : [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text);
  const joined = texts.join('\n').trim();

  if (result.isError) {
    const err = new Error(`${toolName} failed: ${joined || 'Unknown MCP error'}`);
    err.toolName = toolName;
    err.rawText = joined;
    throw err;
  }

  if (!joined) {
    return { raw: result };
  }
  try {
    return JSON.parse(joined);
  } catch {
    return { text: joined, raw: result };
  }
}

export class LightroomMcpSession {
  constructor({
    serverJsonPath = DEFAULT_SERVER_JSON,
    sdkEsmDir,
    transportFactory = null,
    timeoutOverrideMs = null,
    clientName = 'lightroom-local-parity-client',
    clientVersion = '1.0.0',
  } = {}) {
    this.serverJsonPath = serverJsonPath;
    this.sdkEsmDir = sdkEsmDir;
    this.transportFactory = transportFactory;
    this.timeoutOverrideMs = timeoutOverrideMs;
    this.clientName = clientName;
    this.clientVersion = clientVersion;
    this.client = null;
    this.transport = null;
    this.toolMap = new Map();
  }

  async connect() {
    if (this.client) return;
    const { Client, StdioClientTransport } = await loadMcpSdk(this.sdkEsmDir);
    if (typeof this.transportFactory === 'function') {
      this.transport = await this.transportFactory();
    } else {
      const cfg = await loadServerLaunchConfig(this.serverJsonPath);
      this.transport = new StdioClientTransport({
        command: cfg.command,
        args: cfg.args,
        env: { ...process.env, ...cfg.env },
      });
    }
    this.client = new Client(
      { name: this.clientName, version: this.clientVersion },
      { capabilities: {} },
    );
    await this.client.connect(this.transport);
    await this.refreshTools();
  }

  async refreshTools() {
    if (!this.client) {
      throw new Error('LightroomMcpSession not connected');
    }
    const { tools = [] } = await this.client.listTools();
    this.toolMap = new Map(tools.map((t) => [t.name, t]));
    return tools;
  }

  hasTool(name) {
    return this.toolMap.has(name);
  }

  listToolNames() {
    return [...this.toolMap.keys()];
  }

  resolveTimeout(toolName, explicitTimeoutMs) {
    if (Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0) {
      return explicitTimeoutMs;
    }
    if (Number.isFinite(this.timeoutOverrideMs) && this.timeoutOverrideMs > 0) {
      return this.timeoutOverrideMs;
    }
    return LONG_RUNNING_ACTIONS.has(toolName) ? LONG_RUNNING_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
  }

  async callTool(name, args = {}, { timeoutMs } = {}) {
    if (!this.client) {
      await this.connect();
    }
    const effectiveTimeout = this.resolveTimeout(name, timeoutMs);
    const res = await this.client.callTool(
      { name, arguments: args },
      undefined,
      { timeout: effectiveTimeout },
    );
    return extractToolPayload(res, name);
  }

  async fetchPhotoMetadataBatched(photoIds, { sections = [], batchSize = MAX_METADATA_BATCH } = {}) {
    const capped = Math.min(Math.max(1, batchSize), MAX_METADATA_BATCH);
    const photos = [];
    const missing = [];
    for (const chunk of chunkArray(photoIds, capped)) {
      const args = { photo_ids: chunk };
      if (Array.isArray(sections) && sections.length > 0) {
        args.sections = sections;
      }
      const res = await this.callTool('get_photo_metadata', args);
      if (Array.isArray(res?.photos)) photos.push(...res.photos);
      if (Array.isArray(res?.missing)) missing.push(...res.missing);
    }
    return { photos, missing };
  }

  async fetchAiMetadataBatched(photoIds, { batchSize = MAX_AI_METADATA_BATCH } = {}) {
    const capped = Math.min(Math.max(1, batchSize), MAX_AI_METADATA_BATCH);
    const photos = [];
    const missing = [];
    for (const chunk of chunkArray(photoIds, capped)) {
      const res = await this.callTool('get_ai_metadata', { photo_ids: chunk });
      if (Array.isArray(res?.photos)) photos.push(...res.photos);
      if (Array.isArray(res?.missing)) missing.push(...res.missing);
    }
    return { photos, missing };
  }

  async createVirtualCopiesBatched(photoIds, { copyName, batchSize = MAX_VIRTUAL_COPY_BATCH } = {}) {
    const capped = Math.min(Math.max(1, batchSize), MAX_VIRTUAL_COPY_BATCH);
    const copies = [];
    const missing = [];
    for (const chunk of chunkArray(photoIds, capped)) {
      const args = { photo_ids: chunk };
      if (copyName) args.copy_name = copyName;
      const res = await this.callTool('create_virtual_copies', args);
      if (Array.isArray(res?.copies)) copies.push(...res.copies);
      if (Array.isArray(res?.missing)) missing.push(...res.missing);
    }
    return { copies, missing };
  }

  async close() {
    if (this.client) {
      try {
        await this.client.close();
      } catch {
        // Ignore close errors during teardown.
      }
      this.client = null;
    }
    if (this.transport && typeof this.transport.close === 'function') {
      try {
        await this.transport.close();
      } catch {
        // Ignore transport close errors during teardown.
      }
      this.transport = null;
    }
  }
}

export class StateJournal {
  constructor(journalPath, header = {}) {
    this.journalPath = path.resolve(journalPath);
    this.header = header;
    this.data = {
      schema: 'lightroom-parity-state-journal/v1',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      header,
      steps: {},
    };
  }

  async loadOrInit() {
    try {
      const text = await fs.readFile(this.journalPath, 'utf8');
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && parsed.steps && typeof parsed.steps === 'object') {
        this.data = parsed;
        this.data.header = { ...this.data.header, ...this.header };
        return this.data;
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        throw err;
      }
    }
    await this.save();
    return this.data;
  }

  getStep(stepKey) {
    return this.data.steps[stepKey] ?? null;
  }

  async setStep(stepKey, patch) {
    const prev = this.data.steps[stepKey] ?? { stepKey };
    this.data.steps[stepKey] = {
      ...prev,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    await this.save();
    return this.data.steps[stepKey];
  }

  listSteps(statusFilter = null) {
    const entries = Object.values(this.data.steps);
    if (!statusFilter) return entries;
    const allowed = new Set(Array.isArray(statusFilter) ? statusFilter : [statusFilter]);
    return entries.filter((item) => allowed.has(item.status));
  }

  async save() {
    await fs.mkdir(path.dirname(this.journalPath), { recursive: true });
    this.data.updatedAt = new Date().toISOString();
    const tmpPath = `${this.journalPath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(this.data, null, 2), 'utf8');
    await fs.rename(tmpPath, this.journalPath);
  }
}

export { loadMcpSdk };
