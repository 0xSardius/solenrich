#!/usr/bin/env bun
/**
 * Generates a dedicated zero-funds Ed25519 attestation keypair for
 * SolEnrich Signed Provenance Receipts (X-SolEnrich-Receipt / X-SolEnrich-Signature).
 *
 * Run: bun run scripts/generate-signing-key.ts
 * Then set PROVENANCE_SIGNING_KEY on Railway (never commit the seed!).
 */
import { generateEd25519SeedBase64Url } from '../src/lib/provenance';

const { seedBase64Url, publicKeyBase58, kid } = generateEd25519SeedBase64Url();

console.log('Generated dedicated zero-funds Ed25519 provenance keypair:\n');
console.log(`  Key ID (kid):      ${kid}`);
console.log(`  Public Key (b58):  ${publicKeyBase58}`);
console.log(`\nSet this in Railway environment variables (do NOT commit):`);
console.log(`  PROVENANCE_SIGNING_KEY=${seedBase64Url}\n`);
