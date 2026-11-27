import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { lightroomRecipes } from './mcp/lightroom-recipes.mjs';

const standaloneEntry = fileURLToPath(new URL('../node_modules/@mskalski/lightroom-mcp/dist/index.js', import.meta.url));
const monorepoEntry = fileURLToPath(new URL('../runtime/lightroom/node/node_modules/@mskalski/lightroom-mcp/dist/index.js', import.meta.url));
const entry = existsSync(standaloneEntry) ? standaloneEntry : monorepoEntry;
const defaultState = fileURLToPath(new URL('../runtime/lightroom/state', import.meta.url));
const monorepoCwd = fileURLToPath(new URL('../runtime/lightroom/node', import.meta.url));
const upstreamCwd = existsSync(monorepoCwd) ? monorepoCwd : fileURLToPath(new URL('..', import.meta.url));

function callTimeout(env) {
  const value = env.LIGHTROOM_MCP_CALL_TIMEOUT_MS ?? '360000';
  const timeout = Number(value);
  if (!/^\d+$/.test(value) || timeout < 1 || timeout > 2147483647) {
    throw new Error('LIGHTROOM_MCP_CALL_TIMEOUT_MS must be a positive integer within the Node timer range');
  }
  return timeout;
}

export async function createLightroomServer(env = process.env) {
  const timeout = callTimeout(env);
  const server = new Server({ name: 'creative-lightroom', version: '3.0.0' }, { capabilities: { tools: {} } });
  let upstream;
  if (env.LIGHTROOM_MCP_SKIP_UPSTREAM !== '1') {
    upstream = new Client({ name: 'creative-lightroom-proxy', version: '3.0.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      cwd: upstreamCwd,
      env: {
        ...env,
        LIGHTROOM_MCP_TOOLSETS: env.LIGHTROOM_MCP_TOOLSETS ?? 'all',
        LIGHTROOM_MCP_STATE_DIR: (() => { const d = env.LIGHTROOM_MCP_STATE_DIR ?? defaultState; mkdirSync(d, { recursive: true }); return d; })(),
      },
      stderr: 'inherit',
    });
    try {
      await upstream.connect(transport, { timeout: 15000 });
    } catch (error) {
      await upstream.close();
      throw error;
    }
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = [];
    if (upstream) {
      let cursor;
      do {
        const page = await upstream.listTools(cursor ? { cursor } : undefined);
        tools.push(...page.tools.filter(tool => !lightroomRecipes.has(tool.name)));
        cursor = page.nextCursor;
      } while (cursor);
    }
    return { tools: [...tools, ...Array.from(lightroomRecipes.values(), recipe => recipe.tool)] };
  });

  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const recipe = lightroomRecipes.get(params.name);
    if (recipe) return recipe.call(params.arguments ?? {}, {
      stateDir: env.CREATIVE_HOST_DAEMON_STATE_DIR, signal: extra.signal,
    });
    if (!upstream) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${params.name}`);
    return upstream.callTool(params, undefined, { timeout, signal: extra.signal });
  });

  server.onclose = () => {
    if (upstream) void upstream.close().catch(error => console.error(error.message));
  };
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const server = await createLightroomServer();
    await server.connect(new StdioServerTransport());
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void server.close());
  } catch (error) {
    console.error(`Lightroom MCP startup failed: ${error.message}`);
    process.exitCode = 1;
  }
}
