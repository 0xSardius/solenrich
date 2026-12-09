/**
 * Stateless MCP-over-HTTP dispatcher with x402 + MPP payment support.
 *
 * Replaces the SDK's per-request McpServer + StreamableHTTPServerTransport pair
 * (2026-08-02). Everything here is computed once at module load; a request
 * allocates only its own parsed body and response object.
 *
 * Speaks the subset of MCP that a stateless tools-only server needs:
 * initialize, ping, tools/list, tools/call, notifications.
 *
 * Payment paths supported on `tools/call`:
 *  1. Standard HTTP x402 (`@x402/fetch`, `pay curl`): an unpaid single tool call
 *     returns HTTP 402 with the entrypoint's exact `Payment-Required` header and
 *     a JSON-RPC body carrying structured `accepts[]`. Retrying `POST /mcp` with
 *     `Payment-Signature` (v2) or `X-Payment` (v1) settles and returns HTTP 200
 *     plus the `Payment-Response` receipt header.
 *  2. MCP-native x402 (`params._meta["x402/payment"]`): pass the payment payload
 *     in `_meta` (and optionally `X-MCP-Payment-Mode: jsonrpc` to receive 200 +
 *     `isError: true` + `structuredContent` instead of HTTP 402). On success,
 *     the decoded receipt is attached at `result._meta["x402/payment-response"]`.
 *  3. MPP/Stripe (`Authorization: Payment ...`): forwarded to the entrypoint.
 */

import { z } from 'zod';
import {
  MCP_TOOLS,
  McpPaymentRequiredError,
  decodeBase64Json,
  runWithMcpContext,
  type McpFetcher,
  type McpInvokeContext,
} from '../mcp-tools';

const SERVER_INFO = { name: 'SolEnrich', version: '1.0.0' };
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const LATEST_PROTOCOL_VERSION = '2025-06-18';

/** Cap JSON-RPC batch size to bound per-request fan-out and upstream quota burn. */
export const MAX_MCP_BATCH = 20;

// Built once: validation schema + JSON Schema per tool.
const TOOLS = new Map(
  MCP_TOOLS.map((def) => [def.name, { def, schema: z.object(def.inputSchema) }]),
);

const TOOLS_LIST_RESULT = {
  tools: MCP_TOOLS.map((def) => ({
    name: def.name,
    title: def.title,
    description: def.description,
    inputSchema: z.toJSONSchema(z.object(def.inputSchema), { io: 'input' }),
  })),
};

export interface McpHttpContext {
  /** In-process Hono app.fetch or custom fetch for entrypoint dispatch. */
  fetcher?: McpFetcher;
  /** Canonical base URL for internal entrypoint requests. */
  baseUrl?: string;
  /** Payment and attribution headers forwarded from the inbound POST /mcp request. */
  headers?: Record<string, string>;
  /**
   * 'http' (default): return HTTP 402 + Payment-Required header on unpaid single
   * tools/call so standard @x402/fetch clients auto-pay and retry.
   * 'jsonrpc': return HTTP 200 with isError + structuredContent (MCP-native clients).
   */
  paymentMode?: 'http' | 'jsonrpc';
}

export interface McpDispatchOutput {
  status: 200 | 202 | 402;
  body: object | object[] | null;
  headers?: Record<string, string>;
}

type JsonRpcId = string | number;

function rpcResult(id: JsonRpcId, result: unknown) {
  return { jsonrpc: '2.0' as const, id, result };
}

function rpcError(id: JsonRpcId | null, code: number, message: string) {
  return { jsonrpc: '2.0' as const, id, error: { code, message } };
}

export const MCP_PARSE_ERROR = rpcError(null, -32700, 'Parse error: body is not valid JSON');

function encodeMetaPayment(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  if (raw && typeof raw === 'object') {
    return Buffer.from(JSON.stringify(raw), 'utf8').toString('base64');
  }
  return null;
}

function parseMetaFormat(raw: unknown): 'llm' | 'json' | 'both' | undefined {
  if (raw === 'llm' || raw === 'json' || raw === 'both') return raw;
  return undefined;
}

interface SingleDispatchResult {
  status: 200 | 402;
  body: object;
  headers?: Record<string, string>;
}

async function dispatchSingle(
  msg: unknown,
  ctx: McpHttpContext | undefined,
  isBatch: boolean,
): Promise<SingleDispatchResult | null> {
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
    return { status: 200, body: rpcError(null, -32600, 'Invalid Request: expected a JSON-RPC message object') };
  }
  const { id, method, params } = msg as { id?: unknown; method?: unknown; params?: any };

  // Notifications (no id) get no response — the route layer turns null into 202.
  if (id === undefined || id === null) return null;
  if (typeof id !== 'string' && typeof id !== 'number') {
    return { status: 200, body: rpcError(null, -32600, 'Invalid Request: id must be a string or number') };
  }
  if (typeof method !== 'string') {
    return { status: 200, body: rpcError(id, -32600, 'Invalid Request: method must be a string') };
  }

  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion;
      return {
        status: 200,
        body: rpcResult(id, {
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        }),
      };
    }

    case 'ping':
      return { status: 200, body: rpcResult(id, {}) };

    case 'tools/list':
      return { status: 200, body: rpcResult(id, TOOLS_LIST_RESULT) };

    case 'tools/call': {
      const name = params?.name;
      const tool = typeof name === 'string' ? TOOLS.get(name) : undefined;
      if (!tool) {
        return { status: 200, body: rpcError(id, -32602, `Unknown tool: ${String(name)}`) };
      }
      const parsed = tool.schema.safeParse(params?.arguments ?? {});
      if (!parsed.success) {
        return { status: 200, body: rpcError(id, -32602, `Invalid arguments for ${name}: ${parsed.error.message}`) };
      }

      const callHeaders: Record<string, string> = { ...(ctx?.headers ?? {}) };
      const metaPayment = encodeMetaPayment(params?._meta?.['x402/payment']);
      if (metaPayment) {
        callHeaders['payment-signature'] = metaPayment;
        delete callHeaders['x-payment'];
      }
      const format = parseMetaFormat(params?._meta?.['solenrich/format']);

      const invokeCtx: McpInvokeContext = {
        fetcher: ctx?.fetcher,
        baseUrl: ctx?.baseUrl,
        headers: callHeaders,
        format,
        lastPaymentResponse: null,
        lastMppReceipt: null,
        lastProvenanceReceipt: null,
        lastProvenanceSignature: null,
      };

      try {
        const text = await runWithMcpContext(invokeCtx, () => tool.def.handler(parsed.data));
        const meta: Record<string, unknown> = {};
        const responseHeaders: Record<string, string> = {};

        if (invokeCtx.lastPaymentResponse) {
          responseHeaders['payment-response'] = invokeCtx.lastPaymentResponse;
          const x402Receipt = decodeBase64Json(invokeCtx.lastPaymentResponse);
          if (x402Receipt) meta['x402/payment-response'] = x402Receipt;
        }
        if (invokeCtx.lastMppReceipt) {
          responseHeaders['payment-receipt'] = invokeCtx.lastMppReceipt;
          const mppDecoded = decodeBase64Json(invokeCtx.lastMppReceipt);
          meta['mpp/payment-receipt'] = mppDecoded ?? invokeCtx.lastMppReceipt;
        }
        if (invokeCtx.lastProvenanceReceipt && invokeCtx.lastProvenanceSignature) {
          responseHeaders['x-solenrich-receipt'] = invokeCtx.lastProvenanceReceipt;
          responseHeaders['x-solenrich-signature'] = invokeCtx.lastProvenanceSignature;
          const decodedProvenance = decodeBase64Json(invokeCtx.lastProvenanceReceipt);
          meta['solenrich/provenance'] = {
            ...(decodedProvenance ? { receipt: decodedProvenance } : {}),
            receipt_b64url: invokeCtx.lastProvenanceReceipt,
            signature_b64url: invokeCtx.lastProvenanceSignature,
            verify_url: `https://www.solenrich.com/verify#receipt=${encodeURIComponent(invokeCtx.lastProvenanceReceipt)}&sig=${encodeURIComponent(invokeCtx.lastProvenanceSignature)}`,
          };
        }

        const result = {
          content: [{ type: 'text', text }],
          ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
        };
        return {
          status: 200,
          body: rpcResult(id, result),
          headers: Object.keys(responseHeaders).length > 0 ? responseHeaders : undefined,
        };
      } catch (err) {
        if (err instanceof McpPaymentRequiredError) {
          const pr = err.paymentRequired;
          const rpcBody = {
            ...rpcResult(id, {
              content: [{ type: 'text', text: err.message }],
              isError: true,
              ...(pr ? { structuredContent: pr } : {}),
            }),
            // Top-level x402 fields so body-reading x402 clients also parse the challenge.
            ...(pr && typeof pr.x402Version !== 'undefined' ? { x402Version: pr.x402Version } : {}),
            ...(pr && Array.isArray(pr.accepts) ? { accepts: pr.accepts } : {}),
            ...(pr && pr.resource ? { resource: pr.resource } : {}),
          };

          if (!isBatch && ctx?.paymentMode !== 'jsonrpc') {
            return {
              status: 402,
              body: rpcBody,
              headers: Object.keys(err.headers).length > 0 ? err.headers : undefined,
            };
          }
          return { status: 200, body: rpcBody };
        }

        // Tool execution failures are results with isError, not protocol errors
        // (MCP spec) — matches the SDK's behavior for thrown handler errors.
        return {
          status: 200,
          body: rpcResult(id, {
            content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
            isError: true,
          }),
        };
      }
    }

    default:
      return { status: 200, body: rpcError(id, -32601, `Method not found: ${method}`) };
  }
}

/**
 * Dispatch a parsed JSON-RPC body (single message or batch) and return the
 * HTTP status (200, 202, or 402), JSON body, and any x402 headers to emit.
 */
export async function dispatchMcpHttp(
  body: unknown,
  ctx?: McpHttpContext,
): Promise<McpDispatchOutput> {
  if (Array.isArray(body)) {
    if (body.length === 0) {
      return { status: 200, body: rpcError(null, -32600, 'Invalid Request: empty batch') };
    }
    if (body.length > MAX_MCP_BATCH) {
      return {
        status: 200,
        body: rpcError(null, -32600, `Invalid Request: batch size exceeds limit of ${MAX_MCP_BATCH}`),
      };
    }
    const results = (await Promise.all(body.map((item) => dispatchSingle(item, ctx, true)))).filter(
      (r): r is SingleDispatchResult => r !== null,
    );
    if (results.length === 0) return { status: 202, body: null };
    return { status: 200, body: results.map((r) => r.body) };
  }

  const single = await dispatchSingle(body, ctx, false);
  if (single === null) return { status: 202, body: null };
  return single;
}

/** Backwards-compatible wrapper returning only the JSON-RPC body (or null for notifications). */
export async function dispatchMcpRequest(
  body: unknown,
  ctx?: McpHttpContext,
): Promise<object | object[] | null> {
  return (await dispatchMcpHttp(body, ctx)).body;
}
