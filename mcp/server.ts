/**
 * SolEnrich MCP Server — stdio transport (with optional automatic x402 payer)
 *
 * For local Claude Desktop, Claude Code, and Cursor integration.
 * Run: bun run mcp/server.ts
 *
 * Env:
 *   SOLENRICH_URL              API base URL (default: https://api.solenrich.com)
 *   SOLANA_PRIVATE_KEY         Solana wallet secret (base58 or 64-byte JSON array) to auto-pay x402 calls
 *   SOLANA_RPC_URL             Custom Solana RPC URL (recommended; avoids public mainnet-beta drops)
 *   HELIUS_API_KEY             Used for Helius RPC if SOLANA_RPC_URL is not set
 *   EVM_PRIVATE_KEY            Optional Base wallet private key (0x...) to pay in Base USDC
 *   SOLENRICH_MAX_USD_PER_CALL Max USDC per call (default: 0.25)
 *   SOLENRICH_MAX_USD_PER_HOUR Max USDC per rolling hour (default: 1.00)
 *   SOLENRICH_DRY_RUN          Set "true" to inspect prices without signing transactions
 *   SOLENRICH_MCP_FORMAT       Response format override: llm (default) | json | both
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createSolEnrichMcpServer, type McpInvokeContext } from '../src/mcp-tools';
import { createMcpPayerFromEnv } from '../src/lib/mcp-payer';

const baseUrl = process.env.SOLENRICH_URL ?? 'https://api.solenrich.com';
const rawFormat = process.env.SOLENRICH_MCP_FORMAT?.toLowerCase();
const format = rawFormat === 'json' || rawFormat === 'llm' || rawFormat === 'both' ? rawFormat : undefined;

const payer = await createMcpPayerFromEnv(process.env, (msg) => console.error(msg));

if (payer) {
  const s = payer.guard.summary();
  const rails = [
    payer.wallets.solana ? `solana:${payer.wallets.solana.slice(0, 6)}…${payer.wallets.solana.slice(-4)} (${payer.rpcLabel})` : null,
    payer.wallets.base ? `base:${payer.wallets.base.slice(0, 6)}…${payer.wallets.base.slice(-4)}` : null,
  ].filter(Boolean).join(', ');
  const dry = process.env.SOLENRICH_DRY_RUN?.toLowerCase() === 'true' ? ' [DRY RUN]' : '';
  console.error(
    `[solenrich-mcp] Paid mode${dry} — ${rails}; cap $${s.maxPerCallUsd.toFixed(2)}/call, $${s.maxPerHourUsd.toFixed(2)}/hr → ${baseUrl}`,
  );
} else {
  console.error(
    `[solenrich-mcp] Read-only mode (free tools only). Set SOLANA_PRIVATE_KEY or EVM_PRIVATE_KEY to auto-pay x402 calls → ${baseUrl}`,
  );
}

const invokeCtx: McpInvokeContext = {
  baseUrl,
  format,
  ...(payer ? { fetcher: payer.fetcher } : {}),
};

const server = createSolEnrichMcpServer(invokeCtx);
const transport = new StdioServerTransport();
await server.connect(transport);
