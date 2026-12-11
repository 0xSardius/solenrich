/**
 * Ed25519 Signed Provenance Receipts (Milestone 3).
 *
 * Signs every HTTP 200 response from `/entrypoints/{key}/invoke` with a
 * dedicated zero-funds Ed25519 attestation key (`PROVENANCE_SIGNING_KEY`),
 * never the treasury/payout wallet key.
 *
 * Emitted strictly via HTTP headers (`X-SolEnrich-Receipt`, `X-SolEnrich-Signature`)
 * so existing JSON response bodies stay 100% backwards-compatible.
 * Public keys are published at `GET /.well-known/signing-key.json`.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import { decodeBase58 } from './mcp-payer';

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export type PaymentRail = 'x402-solana' | 'x402-base' | 'mpp-stripe' | 'mpp-session' | 'api-key' | 'free';

export interface ProvenanceReceipt {
  v: 1;
  issuer: string;
  kid: string;
  endpoint: string;
  captured_at: string;
  degraded: boolean;
  payload_sha256: string;
  settlement_tx: string | null;
  payment_rail: PaymentRail;
}

export interface PublicSigningKeyDoc {
  kid: string;
  alg: 'Ed25519';
  status: 'active';
  public_key_base58: string;
  public_key_base64url: string;
  public_key_jwk: {
    kty: 'OKP';
    crv: 'Ed25519';
    x: string;
  };
}

export function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  const digits = [0];
  for (const byte of bytes) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i] << 8;
      digits[i] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = '';
  for (let i = 0; i < bytes.length && bytes[i] === 0; i++) out += '1';
  for (let i = digits.length - 1; i >= 0; i--) out += BASE58_ALPHABET[digits[i]];
  return out;
}

/**
 * Parses a dedicated Ed25519 private key from:
 *  - base64url / base64 32-byte raw seed (recommended format from scripts/generate-signing-key.ts)
 *  - PEM PKCS#8 private key
 *  - 64-byte base58 Solana-style keypair (uses the 32-byte Ed25519 seed)
 */
export function parseEd25519PrivateKey(raw: string): KeyObject {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Empty PROVENANCE_SIGNING_KEY');

  if (trimmed.includes('BEGIN PRIVATE KEY')) {
    return createPrivateKey({ key: trimmed, format: 'pem' });
  }

  // Try base64url / base64 32-byte seed first
  const b64Normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
  if (/^[A-Za-z0-9+/]+=*$/.test(b64Normalized)) {
    const buf = Buffer.from(b64Normalized, 'base64');
    if (buf.length === 32) {
      return createPrivateKey({
        key: Buffer.concat([PKCS8_ED25519_PREFIX, buf]),
        format: 'der',
        type: 'pkcs8',
      });
    }
    if (buf.length === 64) {
      return createPrivateKey({
        key: Buffer.concat([PKCS8_ED25519_PREFIX, buf.subarray(0, 32)]),
        format: 'der',
        type: 'pkcs8',
      });
    }
  }

  // Fallback: base58 32-byte seed or 64-byte Solana keypair
  const b58 = decodeBase58(trimmed);
  if (b58.length === 32 || b58.length === 64) {
    return createPrivateKey({
      key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(b58.subarray(0, 32))]),
      format: 'der',
      type: 'pkcs8',
    });
  }

  throw new Error('PROVENANCE_SIGNING_KEY must be a 32-byte Ed25519 seed (base64url/base58), 64-byte keypair, or PEM');
}

export function generateEd25519SeedBase64Url(): { seedBase64Url: string; publicKeyBase58: string; kid: string } {
  const { privateKey } = generateKeyPairSync('ed25519');
  const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer;
  const seed = pkcs8.subarray(pkcs8.length - 32);
  const seedBase64Url = seed.toString('base64url');
  const signer = new ProvenanceSigner({ privateKey: seedBase64Url });
  return {
    seedBase64Url,
    publicKeyBase58: signer.publicKeyDoc.public_key_base58,
    kid: signer.kid,
  };
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Deterministic key order so signature verification never depends on JSON formatting. */
export function canonicalReceiptBytes(receipt: ProvenanceReceipt): Buffer {
  const ordered: ProvenanceReceipt = {
    v: receipt.v,
    issuer: receipt.issuer,
    kid: receipt.kid,
    endpoint: receipt.endpoint,
    captured_at: receipt.captured_at,
    degraded: receipt.degraded,
    payload_sha256: receipt.payload_sha256,
    settlement_tx: receipt.settlement_tx,
    payment_rail: receipt.payment_rail,
  };
  return Buffer.from(JSON.stringify(ordered), 'utf8');
}

export interface ProvenanceSignerOptions {
  privateKey: string;
  issuer?: string;
  kid?: string;
  now?: () => Date;
}

export class ProvenanceSigner {
  private readonly privateKeyObj: KeyObject;
  private readonly publicKeyBytes: Buffer;
  readonly issuer: string;
  readonly kid: string;
  readonly publicKeyDoc: PublicSigningKeyDoc;
  private readonly now: () => Date;

  constructor(opts: ProvenanceSignerOptions) {
    this.privateKeyObj = parseEd25519PrivateKey(opts.privateKey);
    const pubKeyObj = createPublicKey(this.privateKeyObj);
    const spki = pubKeyObj.export({ format: 'der', type: 'spki' }) as Buffer;
    this.publicKeyBytes = spki.subarray(spki.length - 32);
    const pubB64Url = this.publicKeyBytes.toString('base64url');
    const pubB58 = encodeBase58(this.publicKeyBytes);
    const fingerprint = createHash('sha256').update(this.publicKeyBytes).digest('hex').slice(0, 12);

    this.issuer = opts.issuer ?? 'https://api.solenrich.com';
    this.kid = opts.kid?.trim() || `solenrich-ed25519-${fingerprint}`;
    this.now = opts.now ?? (() => new Date());
    this.publicKeyDoc = {
      kid: this.kid,
      alg: 'Ed25519',
      status: 'active',
      public_key_base58: pubB58,
      public_key_base64url: pubB64Url,
      public_key_jwk: {
        kty: 'OKP',
        crv: 'Ed25519',
        x: pubB64Url,
      },
    };
  }

  signResponse(input: {
    endpoint: string;
    bodyBytes: Uint8Array;
    degraded: boolean;
    settlementTx: string | null;
    paymentRail: PaymentRail;
  }): { receipt: ProvenanceReceipt; receiptHeader: string; signatureHeader: string } {
    const receipt: ProvenanceReceipt = {
      v: 1,
      issuer: this.issuer,
      kid: this.kid,
      endpoint: input.endpoint,
      captured_at: this.now().toISOString(),
      degraded: input.degraded,
      payload_sha256: sha256Hex(input.bodyBytes),
      settlement_tx: input.settlementTx,
      payment_rail: input.paymentRail,
    };
    const canonical = canonicalReceiptBytes(receipt);
    const sig = cryptoSign(null, canonical, this.privateKeyObj);
    return {
      receipt,
      receiptHeader: canonical.toString('base64url'),
      signatureHeader: sig.toString('base64url'),
    };
  }
}

export interface VerifyReceiptResult {
  valid: boolean;
  reason?: string;
  receipt?: ProvenanceReceipt;
}

/**
 * Pure verifier for `X-SolEnrich-Receipt` + `X-SolEnrich-Signature` against
 * raw response bytes and a public key (base64url 32-byte key or base58 pubkey).
 */
export function verifyProvenanceHeaders(opts: {
  receiptHeader: string | null | undefined;
  signatureHeader: string | null | undefined;
  bodyBytes: Uint8Array | string;
  publicKeyBase64Url?: string;
  publicKeyBase58?: string;
}): VerifyReceiptResult {
  if (!opts.receiptHeader || !opts.signatureHeader) {
    return { valid: false, reason: 'Missing X-SolEnrich-Receipt or X-SolEnrich-Signature header' };
  }

  let receipt: ProvenanceReceipt;
  let canonical: Buffer;
  try {
    const decodedStr = Buffer.from(opts.receiptHeader, 'base64url').toString('utf8');
    receipt = JSON.parse(decodedStr) as ProvenanceReceipt;
    if (receipt.v !== 1 || typeof receipt.payload_sha256 !== 'string' || typeof receipt.endpoint !== 'string') {
      return { valid: false, reason: 'Malformed provenance receipt schema' };
    }
    canonical = canonicalReceiptBytes(receipt);
  } catch {
    return { valid: false, reason: 'Failed to decode X-SolEnrich-Receipt' };
  }

  const actualHash = sha256Hex(opts.bodyBytes);
  if (actualHash !== receipt.payload_sha256) {
    return { valid: false, reason: 'Payload SHA-256 mismatch (response body modified)', receipt };
  }

  let pubBytes: Buffer;
  try {
    if (opts.publicKeyBase64Url) {
      pubBytes = Buffer.from(opts.publicKeyBase64Url, 'base64url');
    } else if (opts.publicKeyBase58) {
      pubBytes = Buffer.from(decodeBase58(opts.publicKeyBase58));
    } else {
      return { valid: false, reason: 'No public key provided for verification', receipt };
    }
    if (pubBytes.length !== 32) {
      return { valid: false, reason: `Expected 32-byte Ed25519 public key (got ${pubBytes.length})`, receipt };
    }
  } catch {
    return { valid: false, reason: 'Invalid public key encoding', receipt };
  }

  try {
    const pubKeyObj = createPublicKey({
      key: Buffer.concat([SPKI_ED25519_PREFIX, pubBytes]),
      format: 'der',
      type: 'spki',
    });
    const sigBytes = Buffer.from(opts.signatureHeader, 'base64url');
    const ok = cryptoVerify(null, canonical, pubKeyObj, sigBytes);
    return ok
      ? { valid: true, receipt }
      : { valid: false, reason: 'Ed25519 signature verification failed', receipt };
  } catch {
    return { valid: false, reason: 'Signature verification threw', receipt };
  }
}

/** Best-effort check whether an enrichment response body flagged degraded upstreams. */
export function detectDegradedBody(bodyText: string): boolean {
  try {
    const parsed = JSON.parse(bodyText);
    const out = parsed?.output ?? parsed;
    if (!out || typeof out !== 'object') return false;
    if (out.data_quality?.degraded === true) return true;
    if (out.degraded === true) return true;
    return false;
  } catch {
    return false;
  }
}

/** Extracts settlement transaction hash + payment rail from headers on a paid 200 response. */
export function extractSettlementMeta(
  paymentResponseHeader: string | null,
  mppAuthHeader: string | undefined,
  isFreeEndpoint: boolean,
  hasApiKey = false,
): { settlementTx: string | null; paymentRail: PaymentRail } {
  if (isFreeEndpoint) return { settlementTx: null, paymentRail: 'free' };
  if (hasApiKey) return { settlementTx: null, paymentRail: 'api-key' };
  if (paymentResponseHeader) {
    try {
      const decoded = JSON.parse(Buffer.from(paymentResponseHeader, 'base64').toString('utf8')) as Record<string, unknown>;
      const tx = typeof decoded.transaction === 'string'
        ? decoded.transaction
        : typeof decoded.txHash === 'string'
          ? decoded.txHash
          : null;
      const net = typeof decoded.network === 'string' ? decoded.network : '';
      const rail: PaymentRail = net.startsWith('eip155:') ? 'x402-base' : 'x402-solana';
      return { settlementTx: tx, paymentRail: rail };
    } catch {
      return { settlementTx: null, paymentRail: 'x402-solana' };
    }
  }
  if (mppAuthHeader?.startsWith('Payment ')) {
    // Distinguish Solana MPP session credentials from Stripe MPP charge credentials
    try {
      const token = mppAuthHeader.slice('Payment '.length).trim().replace(/-/g, '+').replace(/_/g, '/');
      const decoded = JSON.parse(Buffer.from(token, 'base64').toString('utf8')) as Record<string, any>;
      const method = decoded?.challenge?.method ?? decoded?.method;
      if (typeof method === 'string' && method.toLowerCase() === 'solana') {
        return { settlementTx: null, paymentRail: 'mpp-session' };
      }
    } catch { /* fall back to mpp-stripe */ }
    return { settlementTx: null, paymentRail: 'mpp-stripe' };
  }
  return { settlementTx: null, paymentRail: 'free' };
}
