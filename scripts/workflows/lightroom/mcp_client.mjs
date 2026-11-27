import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "../../..");
export const DEFAULT_SERVER_JSON = path.join(REPO_ROOT, "runtime", "lightroom", "server-edit.json");

const SDK_CLIENT_DIR = path.join(
  REPO_ROOT,
  "runtime",
  "photoshop",
  "node_modules",
  "@modelcontextprotocol",
  "sdk",
  "dist",
  "esm",
  "client"
);

const { Client } = await import(new URL("./index.js", `file:///${SDK_CLIENT_DIR.replace(/\\/g, "/")}/`).href);
const { StdioClientTransport, getDefaultEnvironment } = await import(
  new URL("./stdio.js", `file:///${SDK_CLIENT_DIR.replace(/\\/g, "/")}/`).href
);

/**
 * Matches ACTION_TIMEOUTS_MS in installed @mskalski/lightroom-mcp v0.27.0 (dist/index.js).
 * Client call timeouts are kept slightly higher than server/Lua ceilings so the MCP server
 * can return partial results (e.g. apply_denoise 240s, export 300s) instead of client aborting early.
 */
export const LONG_RUNNING_TOOLS = new Set([
  "export_photos",
  "export_photo_metadata",
  "import_photos",
  "set_process_version",
  "set_lens_blur",
  "apply_denoise",
  "reset_develop_adjustments",
  "create_virtual_copies",
  "apply_auto_adjustments",
  "create_mask",
  "create_mask_batch",
  "combine_mask",
  "remove_photos_from_catalog",
]);

export function defaultTimeoutForTool(toolName, overrideMs = null) {
  if (Number.isFinite(overrideMs) && overrideMs > 0) return overrideMs;
  if (toolName === "ping") return 15_000;
  if (LONG_RUNNING_TOOLS.has(toolName)) return 330_000;
  return 45_000;
}

/**
 * Unpacks MCP tool result blocks, pairing get_photo_preview / get_photo_previews JSON
 * with extracted image blocks (1-based `image_index` or `result.image`).
 */
export function unpackToolResult(raw) {
  const contents = Array.isArray(raw?.content) ? raw.content : [];
  const textBlocks = contents.filter((c) => c.type === "text").map((c) => c.text ?? "");
  const imageBlocks = contents.filter((c) => c.type === "image");
  const text = textBlocks.join("\n");

  let parsed = null;
  if (textBlocks.length > 0) {
    try {
      parsed = JSON.parse(textBlocks[0]);
    } catch {
      parsed = null;
    }
  }

  return {
    isError: raw?.isError === true,
    text,
    parsed,
    images: imageBlocks,
    raw,
  };
}

/**
 * Classifies MCP / plugin / Lightroom modal failures for safe reconciliation and operator hints.
 */
export function classifyToolFailure(errOrText) {
  const msg = errOrText instanceof Error ? errOrText.message : String(errOrText ?? "");
  const lower = msg.toLowerCase();
  if (lower.includes("not a version this tool has been tested on for writing mask geometry")) {
    return {
      kind: "lrc_15_6_version_guard",
      reconcileRequired: false,
      retryBlindlySafe: false,
      message: msg,
    };
  }
  if (
    (lower.includes("detected") && lower.includes("modal")) ||
    lower.includes("modal alert") ||
    lower.includes("modal dialog") ||
    lower.includes("ai updates")
  ) {
    return {
      kind: "lightroom_modal_dialog",
      reconcileRequired: true,
      retryBlindlySafe: false,
      message: msg,
    };
  }
  if (
    lower.includes("request timed out") ||
    lower.includes("timed out") ||
    errOrText?.code === -32001 ||
    lower.includes("restarted during this call") ||
    lower.includes("connection to the lightroom plug-in was lost")
  ) {
    return {
      kind: "timeout_or_connection_uncertain",
      reconcileRequired: true,
      retryBlindlySafe: false,
      message: msg,
    };
  }
  if (lower.includes("unknown tool") || lower.includes("toolset")) {
    return {
      kind: "tool_disabled_by_toolset",
      reconcileRequired: false,
      retryBlindlySafe: false,
      message: msg,
    };
  }
  if (lower.includes("plugin not connected")) {
    return {
      kind: "plugin_not_connected",
      reconcileRequired: false,
      retryBlindlySafe: false,
      message: msg,
    };
  }
  return {
    kind: "tool_error",
    reconcileRequired: false,
    retryBlindlySafe: false,
    message: msg,
  };
}

/**
 * Single persistent stdio MCP session wrapper reusing server-edit.json without modifying global config.
 */
export class LightroomMcpSession {
  constructor(options = {}) {
    this.serverJsonPath = path.resolve(options.serverJsonPath ?? DEFAULT_SERVER_JSON);
    this.toolsetsOverride = options.toolsetsOverride ?? null;
    this.envOverrides = options.envOverrides ?? {};
    this.timeoutOverrideMs = options.timeoutOverrideMs ?? null;
    this.transportFactory = options.transportFactory ?? null;
    this.client = null;
    this.transport = null;
    this.toolsByName = new Map();
    this.configuredToolsets = null;
    this.stderrLines = [];
  }

  async connect() {
    if (this.client) return;
    if (typeof this.transportFactory === "function") {
      this.configuredToolsets = this.toolsetsOverride ?? this.envOverrides.LIGHTROOM_MCP_TOOLSETS ?? "custom";
      this.transport = await this.transportFactory();
    } else {
      const cfg = JSON.parse(fs.readFileSync(this.serverJsonPath, "utf8"));
      const childEnv = {
        ...getDefaultEnvironment(),
        ...(cfg.env ?? {}),
        ...this.envOverrides,
      };
      if (this.toolsetsOverride) {
        childEnv.LIGHTROOM_MCP_TOOLSETS = this.toolsetsOverride;
      }
      this.configuredToolsets = childEnv.LIGHTROOM_MCP_TOOLSETS ?? "all";

      this.transport = new StdioClientTransport({
        command: cfg.command,
        args: cfg.args ?? [],
        cwd: cfg.cwd || undefined,
        env: childEnv,
        stderr: "pipe",
      });

      if (this.transport.stderr) {
        this.transport.stderr.on("data", (chunk) => {
          const lines = String(chunk)
            .split(/\r?\n/)
            .filter(Boolean);
          for (const line of lines) {
            if (this.stderrLines.length < 200) this.stderrLines.push(line);
          }
        });
      }
    }

    this.client = new Client(
      { name: "lightroom-capability-20261114", version: "1.0.0" },
      { capabilities: {} }
    );

    const connectTimeoutMs = Math.min(defaultTimeoutForTool("ping", this.timeoutOverrideMs), 20_000);
    await Promise.race([
      this.client.connect(this.transport),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`MCP connect timed out after ${connectTimeoutMs}ms`)), connectTimeoutMs)
      ),
    ]);

    const listed = await this.client.listTools();
    this.toolsByName.clear();
    for (const t of listed?.tools ?? []) {
      this.toolsByName.set(t.name, t);
    }
  }

  hasTool(name) {
    return this.toolsByName.has(name);
  }

  listToolNames() {
    return [...this.toolsByName.keys()];
  }

  async call(name, args = {}, options = {}) {
    if (!this.client) {
      throw new Error("LightroomMcpSession is not connected; call connect() first.");
    }
    if (!this.toolsByName.has(name)) {
      const hint =
        this.configuredToolsets && !this.configuredToolsets.includes("masks") && !this.configuredToolsets.includes("all")
          ? ` (current LIGHTROOM_MCP_TOOLSETS="${this.configuredToolsets}"; pass --toolsets develop,masks for mask tools without editing server-edit.json)`
          : "";
      const err = new Error(`Tool "${name}" is not enabled on this MCP session${hint}`);
      err.classification = classifyToolFailure(err);
      throw err;
    }

    const timeout = options.timeoutMs ?? defaultTimeoutForTool(name, this.timeoutOverrideMs);
    let raw;
    try {
      raw = await this.client.callTool({ name, arguments: args }, undefined, { timeout });
    } catch (err) {
      err.classification = classifyToolFailure(err);
      throw err;
    }

    const unpacked = unpackToolResult(raw);
    if (unpacked.isError) {
      const err = new Error(unpacked.text || `Tool "${name}" returned isError=true`);
      err.classification = classifyToolFailure(unpacked.text);
      err.unpacked = unpacked;
      throw err;
    }
    return unpacked;
  }

  async close() {
    try {
      if (this.client) await this.client.close();
    } catch {
      // Ignore close race on exit.
    } finally {
      this.client = null;
      this.transport = null;
    }
  }
}

/**
 * Helper to chunk arrays cleanly while respecting v0.27.0 plugin caps (25 virtual copies, 100 metadata, 20 previews).
 */
export function chunkArray(items, chunkSize) {
  if (!Array.isArray(items)) return [];
  const size = Math.max(1, Math.floor(chunkSize));
  const out = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/**
 * Batched get_photo_metadata reader (cap 100 per MCP call).
 * Maps both resolved `id` and normalized `path` back to metadata records.
 */
export async function fetchPhotoMetadataBatched(session, photoIdsOrPaths, { sections = ["developSettings"], batchSize = 100 } = {}) {
  const effectiveBatch = Math.min(100, Math.max(1, batchSize));
  const photos = [];
  const missing = [];
  for (const batch of chunkArray(photoIdsOrPaths, effectiveBatch)) {
    const res = await session.call("get_photo_metadata", {
      photo_ids: batch,
      ...(sections && sections.length > 0 ? { sections } : {}),
    });
    const data = res.parsed ?? {};
    if (Array.isArray(data.photos)) photos.push(...data.photos);
    if (Array.isArray(data.missing)) missing.push(...data.missing);
  }
  return { photos, missing };
}

/**
 * Captures JPEG previews into targetDir using get_photo_previews (<=20 per call, remaining_ids loop)
 * with per-item get_photo_preview fallback if an individual entry fails in batch mode.
 */
export async function capturePreviewsToDir(
  session,
  photoIds,
  targetDir,
  { size = 512, batchSize = 20, maxRounds = 5, prefix = "" } = {}
) {
  fs.mkdirSync(targetDir, { recursive: true });
  const savedById = {};
  const failedById = {};
  const effectiveBatch = Math.min(20, Math.max(1, batchSize));

  for (const initialBatch of chunkArray(photoIds, effectiveBatch)) {
    let queue = [...initialBatch];
    let rounds = 0;
    while (queue.length > 0 && rounds < maxRounds) {
      rounds += 1;
      const res = await session.call("get_photo_previews", { photo_ids: queue, size });
      const data = res.parsed ?? {};
      const previews = Array.isArray(data.previews) ? data.previews : [];
      for (const item of previews) {
        const pid = String(item.photo_id ?? item.requested_id ?? "");
        if (item.error) {
          failedById[pid] = item.error;
          continue;
        }
        const imgIdx = Number(item.image_index);
        const img = Number.isInteger(imgIdx) && imgIdx >= 1 ? res.images[imgIdx - 1] : null;
        if (!img || !img.data) {
          failedById[pid] = "Missing image payload in get_photo_previews response";
          continue;
        }
        const safeName = `${prefix}${pid.replace(/[^a-zA-Z0-9._-]/g, "_")}.jpg`;
        const outPath = path.join(targetDir, safeName);
        fs.writeFileSync(outPath, Buffer.from(img.data, "base64"));
        savedById[pid] = {
          path: outPath,
          width: item.width ?? null,
          height: item.height ?? null,
          bytes: item.bytes ?? null,
        };
      }
      if (data.complete === false && Array.isArray(data.remaining_ids) && data.remaining_ids.length > 0) {
        queue = data.remaining_ids.map(String);
      } else {
        queue = [];
      }
    }
    for (const unrendered of queue) {
      failedById[String(unrendered)] = failedById[String(unrendered)] ?? "Preview batch incomplete after maxRounds";
    }
  }

  return { savedById, failedById };
}
