/**
 * The Twiggy MCP server.
 *
 * Transport: Streamable HTTP at /mcp, stateless. Every request carries its own
 * bearer token, so there is no session to hijack and any replica can serve any
 * request. A fresh Server is built per request, bound to the authenticated
 * user: a tool handler has no way to act for anyone else.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import { authenticate } from '../auth/service.js';
import type { AppContext } from '../context.js';
import { AppError, isAppError } from '../domain/errors.js';
import type { User } from '../domain/types.js';
import { bearerToken, limiter } from '../http/middleware.js';
import { SERVER_INSTRUCTIONS, TOOL_BY_NAME, TOOLS, type ToolDef } from './tools.js';

export const SERVER_INFO = { name: 'twiggy', title: 'Twiggy food delivery', version: '1.0.0' };

// ---------------------------------------------------------------------------
// JSON Schema for tools/list
// ---------------------------------------------------------------------------
/** `$schema` and `additionalProperties` trip up several LLM tool-calling APIs; the server ignores unknown keys anyway. */
function portable(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(portable);
  if (schema && typeof schema === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(schema)) {
      if (k === '$schema' || k === 'additionalProperties') continue;
      out[k] = portable(v);
    }
    return out;
  }
  return schema;
}

export interface ListedTool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  annotations: ToolDef['annotations'] & { title: string };
}

export const LISTED_TOOLS: ListedTool[] = TOOLS.map((t) => ({
  name: t.name,
  title: t.title,
  description: t.description,
  inputSchema: portable(z.toJSONSchema(t.input, { io: 'input' })) as Record<string, unknown>,
  outputSchema: portable(z.toJSONSchema(t.output)) as Record<string, unknown>,
  annotations: { title: t.title, ...t.annotations },
}));

// ---------------------------------------------------------------------------
// Argument normalisation: be liberal in what we accept. Different models and
// harnesses send camelCase, numbers as strings, nulls for "not set", or a
// near-miss parameter name. None of that should fail an order.
// ---------------------------------------------------------------------------
const snake = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[-\s]+/g, '_').toLowerCase();

function baseType(schema: any): { type: string; def: any } {
  let s = schema;
  while (s?._zod?.def && ['optional', 'nullable', 'default'].includes(s._zod.def.type)) s = s._zod.def.innerType;
  return { type: s?._zod?.def?.type ?? 'unknown', def: s?._zod?.def };
}

function coerce(schema: unknown, value: unknown): unknown {
  const { type, def } = baseType(schema);
  if (type === 'number' && typeof value === 'string') {
    const m = /^\s*(?:₹|rs\.?|inr)?\s*(-?\d+(?:\.\d+)?)\s*$/i.exec(value);
    return m ? Number(m[1]) : value;
  }
  if (type === 'boolean') {
    if (typeof value === 'string') {
      const v = value.trim().toLowerCase();
      if (['true', 'yes', '1'].includes(v)) return true;
      if (['false', 'no', '0'].includes(v)) return false;
    }
    if (value === 1) return true;
    if (value === 0) return false;
  }
  if (type === 'array' && typeof value === 'string') return value.split(',').map((s) => s.trim()).filter(Boolean);
  if (type === 'string' && typeof value === 'number') return String(value);
  if (type === 'enum' && typeof value === 'string') {
    const options = Object.values(def?.entries ?? {}) as string[];
    const hit = options.find((o) => o.toLowerCase() === value.trim().toLowerCase());
    return hit ?? value;
  }
  return value;
}

export function normaliseArgs(tool: ToolDef, raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const shape = tool.input.shape as Record<string, unknown>;
  const entries = Object.entries(raw as Record<string, unknown>).filter(([, v]) => v !== null && v !== undefined && v !== '');
  // Canonical names first so an alias can never override an explicit argument.
  for (const [k, v] of entries) if (k in shape) out[k] = coerce(shape[k], v);
  for (const [k, v] of entries) {
    if (k in shape) continue;
    let key = snake(k);
    if (!(key in shape)) key = tool.aliases?.[key] ?? key;
    if (key in shape && !(key in out)) out[key] = coerce(shape[key], v);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tool execution
// ---------------------------------------------------------------------------
function errorResult(error: { code: string; message: string; hint?: string; details?: unknown }): CallToolResult {
  // Errors are returned as tool results (isError) so the model can read them and recover.
  return { content: [{ type: 'text', text: JSON.stringify({ error }) }], isError: true };
}

export async function executeTool(ctx: AppContext, user: User, name: string, rawArgs: unknown): Promise<CallToolResult> {
  const tool = TOOL_BY_NAME.get(name);
  if (!tool) throw new McpError(ErrorCode.InvalidParams, `Unknown tool "${name}". Available: ${TOOLS.map((t) => t.name).join(', ')}.`);
  const args = normaliseArgs(tool, rawArgs);
  if (name === 'place_order' && (typeof args.confirmation_id !== 'string' || !args.confirmation_id.trim())) {
    // The most important refusal on this server gets its own code rather than a generic schema error.
    return errorResult({
      code: 'CONFIRMATION_REQUIRED',
      message: 'place_order needs the confirmation_id from preview_order. No order was placed.',
      hint: 'Call preview_order, show the summary to the user, and call place_order with its confirmation_id only after they say yes.',
    });
  }
  const parsed = tool.input.safeParse(args);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`);
    return errorResult({ code: 'VALIDATION_ERROR', message: `Invalid arguments for ${name}: ${problems.join('; ')}`, hint: 'Check the tool input schema and try again.' });
  }
  try {
    const result = JSON.parse(JSON.stringify(await tool.run(ctx, user, parsed.data))) as Record<string, unknown>;
    if (ctx.config.nodeEnv !== 'production') {
      const check = tool.output.safeParse(result);
      if (!check.success) console.warn(`[mcp] ${name} output does not match its schema:`, check.error.issues.slice(0, 3));
    }
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
  } catch (err) {
    if (isAppError(err)) return errorResult(err.toJSON());
    console.error(`[mcp] ${name} failed:`, err);
    return errorResult(new AppError('INTERNAL', 'The tool failed unexpectedly. Try again.').toJSON());
  }
}

export function buildMcpServer(ctx: AppContext, user: User): Server {
  const server = new Server(SERVER_INFO, { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: LISTED_TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => executeTool(ctx, user, request.params.name, request.params.arguments));
  return server;
}

/** A real MCP client wired to a per-user server in-process. Genie uses this: it has no private path to the commerce layer. */
export async function connectInMemory(ctx: AppContext, user: User): Promise<{ client: Client; close: () => Promise<void> }> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = buildMcpServer(ctx, user);
  const client = new Client({ name: 'genie', version: '1.0.0' });
  await server.connect(serverSide);
  await client.connect(clientSide);
  return {
    client,
    close: async () => {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    },
  };
}

// ---------------------------------------------------------------------------
// HTTP mount
// ---------------------------------------------------------------------------
function rpcError(res: Response, status: number, code: number, message: string): void {
  res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null });
}

/** The spec asks clients to accept both JSON and SSE. Hand-rolled clients often send neither; do not fail them for it. */
function ensureAcceptHeader(req: Request): void {
  const wanted = 'application/json, text/event-stream';
  const current = req.headers.accept ?? '';
  if (current.includes('application/json') && current.includes('text/event-stream')) return;
  req.headers.accept = wanted;
  const raw = req.rawHeaders;
  const at = raw.findIndex((h, i) => i % 2 === 0 && h.toLowerCase() === 'accept');
  if (at >= 0) raw[at + 1] = wanted;
  else raw.push('Accept', wanted);
}

export function mountMcp(app: Express, ctx: AppContext): void {
  const rate = limiter({ windowMs: 60_000, limit: 1200 });

  app.use('/mcp', (req, res, next) => {
    res.set({
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
      'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate',
      'Access-Control-Max-Age': '86400',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.post('/mcp', rate, async (req, res) => {
    const found = await authenticate(ctx, bearerToken(req));
    if (!found) {
      res.set('WWW-Authenticate', 'Bearer realm="twiggy", error="invalid_token"');
      rpcError(res, 401, -32001, 'Unauthorized: send "Authorization: Bearer <token>". Get a token from POST /api/eval/token or from the web app (Profile -> MCP access).');
      return;
    }
    ensureAcceptHeader(req);
    const server = buildMcpServer(ctx, found.user);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('[mcp] transport error:', err);
      if (!res.headersSent) rpcError(res, 500, -32603, 'Internal server error');
    }
  });

  // Stateless server: there is no server-initiated stream to open and no session to delete.
  const notAllowed = (_req: Request, res: Response) => {
    res.set('Allow', 'POST');
    rpcError(res, 405, -32000, 'Method not allowed. This MCP server is stateless: use POST.');
  };
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);
}
