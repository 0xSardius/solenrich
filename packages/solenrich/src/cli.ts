#!/usr/bin/env node
/**
 * SolEnrich CLI:
 *   npx -y solenrich mcp            — Zero-clone Paid MCP stdio↔HTTP bridge with SpendGuard
 *   npx -y solenrich check <mint>   — One-line pre-trade token safety check ($0.02 paid, or free demo)
 */
import * as readline from 'node:readline';
import { createSolEnrichClient, DEFAULT_BASE_URL, SpendCapError } from './index.js';

function parseEnvNumber(raw: string | undefined, fallback: number): number {
  if (!raw || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

async function runMcpBridge(): Promise<void> {
  const baseUrl = (process.env.SOLENRICH_URL ?? DEFAULT_BASE_URL).replace(/\/$/, '');
  const mcpUrl = `${baseUrl}/mcp`;
  const dryRun = process.env.SOLENRICH_DRY_RUN?.toLowerCase() === 'true';

  const apiKey = process.env.SOLENRICH_API_KEY?.trim() || undefined;
  const sol = await createSolEnrichClient({
    baseUrl,
    apiKey,
    solanaPrivateKey: process.env.SOLANA_PRIVATE_KEY,
    solanaRpcUrl: process.env.SOLANA_RPC_URL,
    heliusApiKey: process.env.HELIUS_API_KEY,
    evmPrivateKey: process.env.EVM_PRIVATE_KEY,
    baseRpcUrl: process.env.BASE_RPC_URL,
    maxUsdPerCall: parseEnvNumber(process.env.SOLENRICH_MAX_USD_PER_CALL, 0.25),
    maxUsdPerHour: parseEnvNumber(process.env.SOLENRICH_MAX_USD_PER_HOUR, 1.0),
    dryRun,
    cache: false,
    userAgent: 'solenrich-mcp-cli/1.0.0',
    onSpend: (e) => {
      console.error(
        `[solenrich-mcp] paid $${e.usd.toFixed(4)} USDC (${e.network}) — 1h spend: $${e.spentLastHourUsd.toFixed(4)}/$${e.maxPerHourUsd.toFixed(2)}`,
      );
    },
  });

  const s = sol.guard.summary();
  if (apiKey) {
    console.error(`[solenrich-mcp] API key mode (${apiKey.slice(0, 12)}…) → ${mcpUrl}`);
  } else if (sol.wallets.solana || sol.wallets.base) {
    const rails = [
      sol.wallets.solana ? `solana:${sol.wallets.solana.slice(0, 6)}…${sol.wallets.solana.slice(-4)}` : null,
      sol.wallets.base ? `base:${sol.wallets.base.slice(0, 6)}…${sol.wallets.base.slice(-4)}` : null,
    ].filter(Boolean).join(', ');
    console.error(
      `[solenrich-mcp] Paid stdio bridge${dryRun ? ' [DRY RUN]' : ''} — ${rails}; cap $${s.maxPerCallUsd.toFixed(2)}/call, $${s.maxPerHourUsd.toFixed(2)}/hr → ${mcpUrl}`,
    );
  } else {
    console.error(
      `[solenrich-mcp] Read-only mode (set SOLANA_PRIVATE_KEY or EVM_PRIVATE_KEY to auto-pay) → ${mcpUrl}`,
    );
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const rawFormat = process.env.SOLENRICH_MCP_FORMAT?.toLowerCase();
  const formatOverride = rawFormat === 'json' || rawFormat === 'llm' || rawFormat === 'both' ? rawFormat : undefined;

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg: any;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`,
      );
      return;
    }

    if (formatOverride && msg?.method === 'tools/call' && msg?.params && typeof msg.params === 'object') {
      msg.params._meta = { ...(msg.params._meta ?? {}), 'solenrich/format': formatOverride };
    }

    try {
      const res = await sol.fetch(mcpUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent': 'solenrich-mcp-cli/1.0.0',
        },
        body: JSON.stringify(msg),
      });
      if (res.status === 202) return; // JSON-RPC notification
      const text = await res.text();
      if (text.trim()) process.stdout.write(`${text.trim()}\n`);
    } catch (err) {
      const id = msg?.id ?? null;
      if (id === null || id === undefined) return;
      const errText = err instanceof SpendCapError ? err.message : err instanceof Error ? err.message : String(err);
      const out = {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: errText }],
          isError: true,
        },
      };
      process.stdout.write(`${JSON.stringify(out)}\n`);
    }
  });
}

async function runQuickCheck(mint: string | undefined): Promise<void> {
  if (!mint) {
    console.error('Usage: solenrich check <solana-token-mint>');
    process.exit(1);
  }
  const baseUrl = (process.env.SOLENRICH_URL ?? DEFAULT_BASE_URL).replace(/\/$/, '');
  const apiKey = process.env.SOLENRICH_API_KEY?.trim() || undefined;
  const hasKey = !!(apiKey || process.env.SOLANA_PRIVATE_KEY || process.env.EVM_PRIVATE_KEY);

  if (!hasKey) {
    console.error('No SOLENRICH_API_KEY or SOLANA_PRIVATE_KEY set — running free /demo/enrich (10/hr limit)...\n');
    const res = await fetch(`${baseUrl}/demo/enrich`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: mint }),
    });
    const json = (await res.json()) as any;
    console.log(json.llm_summary ?? JSON.stringify(json, null, 2));
    return;
  }

  const dryRun = process.env.SOLENRICH_DRY_RUN?.toLowerCase() === 'true';
  const sol = await createSolEnrichClient({
    baseUrl,
    apiKey,
    solanaPrivateKey: process.env.SOLANA_PRIVATE_KEY,
    solanaRpcUrl: process.env.SOLANA_RPC_URL,
    heliusApiKey: process.env.HELIUS_API_KEY,
    evmPrivateKey: process.env.EVM_PRIVATE_KEY,
    baseRpcUrl: process.env.BASE_RPC_URL,
    maxUsdPerCall: parseEnvNumber(process.env.SOLENRICH_MAX_USD_PER_CALL, 0.25),
    maxUsdPerHour: parseEnvNumber(process.env.SOLENRICH_MAX_USD_PER_HOUR, 1.0),
    dryRun,
    verifyProvenance: true,
  });

  try {
    const res = await sol.dueDiligence({ mint, format: 'both' });
    console.log(res.output?.llm_summary ?? JSON.stringify(res.output, null, 2));
    if (res.provenance?.valid) {
      console.error(`\n[verified] Ed25519 receipt kid=${res.provenance.receipt?.kid} tx=${res.provenance.receipt?.settlement_tx ?? 'n/a'}`);
    }
  } catch (err) {
    if (err instanceof SpendCapError) {
      console.error(`[solenrich] ${err.message}`);
      process.exit(dryRun ? 0 : 1);
    }
    throw err;
  }
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === 'mcp') {
  await runMcpBridge();
} else if (cmd === 'check') {
  await runQuickCheck(arg);
} else {
  console.log(`SolEnrich CLI v1.0.0

Commands:
  solenrich mcp            Start zero-clone Paid MCP stdio server (with USDC spend caps)
  solenrich check <mint>   Run a pre-trade token safety check (paid due-diligence or free demo)
`);
}
