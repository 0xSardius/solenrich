/**
 * SolEnrich Safe-Swap Pre-Trade Guard (~60 lines)
 *
 * Demonstrates the production agent trading guardrail using `npm i solenrich`:
 *   1. Pre-trade vetting (`dueDiligence`) paid in USDC over x402 with SpendGuard caps
 *   2. Cryptographic Ed25519 provenance verification + shareable audit proof link
 *   3. Hard block on RISKY verdict or invalid signature before any swap executes
 *   4. Post-entry exit check (`exitSignal`) to monitor an open position
 *
 * Usage:
 *   npm install
 *   SOLANA_PRIVATE_KEY=<key> SOLANA_RPC_URL=<helius-rpc> npm run guard -- DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263
 *   # Or inspect exact prices without spending USDC:
 *   SOLANA_PRIVATE_KEY=<key> SOLENRICH_DRY_RUN=true npm run guard -- DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263
 */
import { createSolEnrichClient, SpendCapError } from 'solenrich';

const DEFAULT_MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'; // BONK
const mint = process.argv[2] ?? DEFAULT_MINT;
const dryRun = process.env.SOLENRICH_DRY_RUN?.toLowerCase() === 'true';

const sol = await createSolEnrichClient({
  solanaPrivateKey: process.env.SOLANA_PRIVATE_KEY,
  solanaRpcUrl: process.env.SOLANA_RPC_URL,
  heliusApiKey: process.env.HELIUS_API_KEY,
  evmPrivateKey: process.env.EVM_PRIVATE_KEY,
  maxUsdPerCall: 0.10,
  maxUsdPerHour: 1.00,
  dryRun,
  verifyProvenance: true,
});

try {
  // 1. Pre-trade rug, authority, LP, whale, and slippage check ($0.02 USDC)
  console.log(`\n[guard] Checking ${mint} via SolEnrich due-diligence...`);
  const dd = await sol.dueDiligence({ mint, format: 'both' });

  // 2. Require valid Ed25519 attestation before trusting the verdict
  if (!dd.provenance?.valid) {
    throw new Error(`Refusing trade: invalid SolEnrich provenance receipt (${dd.provenance?.reason})`);
  }

  const receiptHeader = dd.headers.get('x-solenrich-receipt') ?? '';
  const sigHeader = dd.headers.get('x-solenrich-signature') ?? '';
  const verifyUrl = `https://www.solenrich.com/verify#receipt=${encodeURIComponent(receiptHeader)}&sig=${encodeURIComponent(sigHeader)}`;

  const { verdict, risk_score, risk_factors } = dd.output;
  console.log(`[guard] Verdict: ${verdict} (risk_score=${risk_score}, cost=$${dd.costUsd.toFixed(4)} USDC, cached=${dd.cached})`);
  console.log(`[guard] Ed25519 receipt verified (kid=${dd.provenance.receipt?.kid})`);
  console.log(`[guard] Shareable proof: ${verifyUrl}`);

  if (verdict === 'RISKY') {
    console.error(`[guard] BLOCKED SWAP — token flagged RISKY:`, risk_factors);
    process.exit(2);
  }

  // 3. Safe to quote & execute your swap (e.g. Jupiter Ultra / Swap API)
  console.log(`[guard] PASSED pre-trade gate (${verdict}). Ready to execute swap and log signed receipt.`);

  // 4. Optional post-entry exit check (set CHECK_EXIT=1 to also run exit-signal)
  if (process.env.CHECK_EXIT === '1') {
    const entryPrice = dd.output?.token?.price_usd;
    const exit = await sol.exitSignal({ mint, entry_price_usd: entryPrice, format: 'both' });
    console.log(`[guard] Exit check: ${exit.output.verdict} (exit_score=${exit.output.exit_score})`);
  }
} catch (err) {
  if (err instanceof SpendCapError) {
    console.log(`[guard] Stopped by SpendGuard: ${err.message}`);
    process.exit(dryRun ? 0 : 1);
  }
  throw err;
}
