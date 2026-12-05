/**
 * Self-contained Ed25519 receipt verification and base58 utilities for the solenrich npm package.
 */
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map<string, number>([...BASE58_ALPHABET].map((c, i) => [c, i]));

export function decodeBase58(input: string): Uint8Array {
  const trimmed = input.trim();
  if (!trimmed) throw new Error('Empty base58 string');
  const bytes: number[] = [];
  for (const ch of trimmed) {
    const val = BASE58_MAP.get(ch);
    if (val === undefined) throw new Error(`Invalid base58 character: "${ch}"`);
    let carry = val;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (let i = 0; i < trimmed.length && trimmed[i] === '1'; i++) {
    bytes.push(0);
  }
  return new Uint8Array(bytes.reverse());
}

export function decodeSolanaSecretKey(raw: string): Uint8Array {
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    const arr = JSON.parse(trimmed);
    if (!Array.isArray(arr) || arr.length !== 64 || arr.some((n) => typeof n !== 'number' || n < 0 || n > 255)) {
      throw new Error('Solana private key JSON array must contain 64 byte values (0-255)');
    }
    return new Uint8Array(arr);
  }
  const decoded = decodeBase58(trimmed);
  if (decoded.length !== 64) {
    throw new Error(`Solana private key decoded to ${decoded.length} bytes; expected 64`);
  }
  return decoded;
}

export function decodeBase64Json(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface ProvenanceReceipt {
  v: 1;
  issuer: string;
  kid: string;
  endpoint: string;
  captured_at: string;
  degraded: boolean;
  payload_sha256: string;
  settlement_tx: string | null;
  payment_rail: 'x402-solana' | 'x402-base' | 'mpp-stripe' | 'mpp-session' | 'free';
}

export interface SigningKeyEntry {
  kid: string;
  alg: 'Ed25519';
  status: string;
  public_key_base58: string;
  public_key_base64url: string;
}

export interface VerifyReceiptResult {
  valid: boolean;
  reason?: string;
  receipt?: ProvenanceReceipt;
}

export function verifyReceipt(opts: {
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
    receipt = JSON.parse(Buffer.from(opts.receiptHeader, 'base64url').toString('utf8')) as ProvenanceReceipt;
    if (receipt.v !== 1 || typeof receipt.payload_sha256 !== 'string' || typeof receipt.endpoint !== 'string') {
      return { valid: false, reason: 'Malformed provenance receipt schema' };
    }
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
    canonical = Buffer.from(JSON.stringify(ordered), 'utf8');
  } catch {
    return { valid: false, reason: 'Failed to decode X-SolEnrich-Receipt' };
  }

  const actualHash = createHash('sha256').update(opts.bodyBytes).digest('hex');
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
      return { valid: false, reason: 'No public key provided', receipt };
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
    return ok ? { valid: true, receipt } : { valid: false, reason: 'Ed25519 signature verification failed', receipt };
  } catch {
    return { valid: false, reason: 'Signature verification threw', receipt };
  }
}
