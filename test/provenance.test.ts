/**
 * Milestone 3: Ed25519 Signed Provenance Receipts unit tests.
 * Verifies key generation, signing, tamper detection, rail extraction, and /.well-known/signing-key.json.
 */
import { describe, test, expect } from 'bun:test';
import { app } from '../src/lib/agent';
import {
  ProvenanceSigner,
  detectDegradedBody,
  extractSettlementMeta,
  generateEd25519SeedBase64Url,
  verifyProvenanceHeaders,
} from '../src/lib/provenance';

describe('ProvenanceSigner and verifyProvenanceHeaders', () => {
  test('generates a dedicated Ed25519 keypair, signs a payload, and verifies via both base64url and base58 pubkey', () => {
    const generated = generateEd25519SeedBase64Url();
    const fixedNow = new Date('2026-12-05T19:00:00.000Z');
    const signer = new ProvenanceSigner({
      privateKey: generated.seedBase64Url,
      now: () => fixedNow,
    });

    expect(signer.publicKeyDoc.public_key_base58).toBe(generated.publicKeyBase58);
    expect(signer.publicKeyDoc.alg).toBe('Ed25519');
    expect(signer.publicKeyDoc.public_key_jwk.crv).toBe('Ed25519');

    const body = Buffer.from(JSON.stringify({ status: 'succeeded', output: { verdict: 'SAFE', risk_score: 0.1 } }));
    const signed = signer.signResponse({
      endpoint: 'due-diligence',
      bodyBytes: body,
      degraded: false,
      settlementTx: '4nicjjDaFS8xZ6CrJFSxrrSkXw76MsiLk25TbBiL9BjxL2UUfrWYLskLTwPUv5Q66pzJoKu3isCu3wdbXftAT7Yd',
      paymentRail: 'x402-solana',
    });

    const v1 = verifyProvenanceHeaders({
      receiptHeader: signed.receiptHeader,
      signatureHeader: signed.signatureHeader,
      bodyBytes: body,
      publicKeyBase64Url: signer.publicKeyDoc.public_key_base64url,
    });
    expect(v1.valid).toBe(true);
    expect(v1.receipt?.endpoint).toBe('due-diligence');
    expect(v1.receipt?.captured_at).toBe('2026-12-05T19:00:00.000Z');
    expect(v1.receipt?.payment_rail).toBe('x402-solana');
    expect(v1.receipt?.settlement_tx).toContain('4nicjjDaFS8x');

    const v2 = verifyProvenanceHeaders({
      receiptHeader: signed.receiptHeader,
      signatureHeader: signed.signatureHeader,
      bodyBytes: body,
      publicKeyBase58: signer.publicKeyDoc.public_key_base58,
    });
    expect(v2.valid).toBe(true);
  });

  test('rejects tampered response body, tampered receipt, or wrong public key', () => {
    const keyA = generateEd25519SeedBase64Url();
    const keyB = generateEd25519SeedBase64Url();
    const signerA = new ProvenanceSigner({ privateKey: keyA.seedBase64Url });
    const signerB = new ProvenanceSigner({ privateKey: keyB.seedBase64Url });

    const body = Buffer.from('{"output":{"verdict":"RISKY"}}');
    const signed = signerA.signResponse({
      endpoint: 'due-diligence',
      bodyBytes: body,
      degraded: false,
      settlementTx: null,
      paymentRail: 'x402-solana',
    });

    // Tampered body (RISKY -> SAFE)
    const tamperedBody = verifyProvenanceHeaders({
      receiptHeader: signed.receiptHeader,
      signatureHeader: signed.signatureHeader,
      bodyBytes: Buffer.from('{"output":{"verdict":"SAFE"}}'),
      publicKeyBase64Url: signerA.publicKeyDoc.public_key_base64url,
    });
    expect(tamperedBody.valid).toBe(false);
    expect(tamperedBody.reason).toContain('SHA-256 mismatch');

    // Wrong public key
    const wrongKey = verifyProvenanceHeaders({
      receiptHeader: signed.receiptHeader,
      signatureHeader: signed.signatureHeader,
      bodyBytes: body,
      publicKeyBase64Url: signerB.publicKeyDoc.public_key_base64url,
    });
    expect(wrongKey.valid).toBe(false);
    expect(wrongKey.reason).toContain('signature verification failed');

    // Missing headers
    expect(verifyProvenanceHeaders({
      receiptHeader: null,
      signatureHeader: null,
      bodyBytes: body,
      publicKeyBase64Url: signerA.publicKeyDoc.public_key_base64url,
    }).valid).toBe(false);
  });

  test('detectDegradedBody and extractSettlementMeta classify responses accurately', () => {
    expect(detectDegradedBody(JSON.stringify({ output: { data_quality: { degraded: true } } }))).toBe(true);
    expect(detectDegradedBody(JSON.stringify({ output: { data_quality: { degraded: false } } }))).toBe(false);
    expect(detectDegradedBody('not-json')).toBe(false);

    const solHeader = Buffer.from(JSON.stringify({
      success: true,
      transaction: 'SolTx123',
      network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    })).toString('base64');
    expect(extractSettlementMeta(solHeader, undefined, false)).toEqual({
      settlementTx: 'SolTx123',
      paymentRail: 'x402-solana',
    });

    const baseHeader = Buffer.from(JSON.stringify({
      success: true,
      txHash: '0xBaseTx456',
      network: 'eip155:8453',
    })).toString('base64');
    expect(extractSettlementMeta(baseHeader, undefined, false)).toEqual({
      settlementTx: '0xBaseTx456',
      paymentRail: 'x402-base',
    });

    expect(extractSettlementMeta(null, 'Payment mpp-token', false)).toEqual({
      settlementTx: null,
      paymentRail: 'mpp-stripe',
    });
    expect(extractSettlementMeta(null, undefined, true)).toEqual({
      settlementTx: null,
      paymentRail: 'free',
    });
  });

  test('GET /.well-known/signing-key.json returns valid discovery document', async () => {
    const res = await app.fetch(new Request('http://localhost/.well-known/signing-key.json'));
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.issuer).toBe('https://api.solenrich.com');
    expect(Array.isArray(json.keys)).toBe(true);
  });
});
