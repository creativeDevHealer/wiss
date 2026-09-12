import "server-only";
import {
  createHash,
  createHmac,
  randomBytes,
  scrypt as scryptCb,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";
import { kmsReady, needsRotation, open, reseal, seal } from "./kms";

const scrypt = promisify(scryptCb) as (
  password: string | Buffer,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

// ---------------------------------------------------------------------------
// Passwords. §20
//
// scrypt from node:crypto rather than a native bcrypt/argon2 binding: no build
// toolchain, no prebuilt-binary supply chain, and it is the memory-hard KDF the
// platform already ships. Parameters are stored in the hash string so they can
// be raised later without invalidating existing passwords — `needsRehash`
// reports when a stored hash is below the current cost.
// ---------------------------------------------------------------------------
const SCRYPT = { N: 1 << 15, r: 8, p: 1, keylen: 32, maxmem: 64 * 1024 * 1024 };

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password.normalize("NFKC"), salt, SCRYPT.keylen, SCRYPT);
  return [
    "scrypt",
    SCRYPT.N,
    SCRYPT.r,
    SCRYPT.p,
    salt.toString("base64url"),
    key.toString("base64url"),
  ].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltB64, keyB64] = parts;
  const salt = Buffer.from(saltB64, "base64url");
  const expected = Buffer.from(keyB64, "base64url");
  let actual: Buffer;
  try {
    actual = await scrypt(password.normalize("NFKC"), salt, expected.length, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
      maxmem: SCRYPT.maxmem,
    });
  } catch {
    return false;
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function needsRehash(stored: string): boolean {
  const parts = stored.split("$");
  return parts[0] !== "scrypt" || Number(parts[1]) < SCRYPT.N;
}

// ---------------------------------------------------------------------------
// Opaque tokens. Session handles, reset links, share links.
//
// The plaintext is returned once, to be put in a cookie or an email; only the
// SHA-256 is stored. A database dump therefore does not yield a working
// session. SHA-256 is right here where it is wrong for passwords: the input is
// 256 bits of entropy we generated, so there is nothing to brute-force.
// ---------------------------------------------------------------------------
export function newToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashToken(token) };
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function sha256(input: Buffer | string): string {
  return createHash("sha256").update(input).digest("hex");
}

/** Constant-time compare for signatures and tokens supplied by a caller. */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function hmacHex(secret: string, payload: string | Buffer): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

// ---------------------------------------------------------------------------
// Envelope encryption. §4.5, NFR-030, NFR-033
//
// OAuth access and refresh tokens and phone numbers are stored as bytea. Each
// value is encrypted under its own data key, and the data key is wrapped by a
// key-encryption key held by the KMS provider (kms.ts) — never by a key sitting
// in configuration next to the data it protects. The blob names the key that
// wrapped it, so a new key can be made active and every stored value rotated
// onto it (`rotateSecret`, maintenance.kms_rotate) without a schema change.
//
// The two functions every caller uses keep their synchronous signatures. With a
// provider whose keys load asynchronously, `kmsReady()` has already run by the
// time a request or a job reaches them (http.ts, api/ops.ts); the *Async
// variants below await it themselves for code outside those paths.
// ---------------------------------------------------------------------------
const MIN_BLOB = 1 + 12 + 16;

export function encryptSecret(plaintext: string | null | undefined): Buffer | null {
  if (plaintext == null || plaintext === "") return null;
  return seal(plaintext);
}

/** Decrypts either format: envelope (v2) or the single-key blobs written before it (v1). */
export function decryptSecret(blob: Buffer | Uint8Array | null | undefined): string | null {
  if (!blob || blob.length < MIN_BLOB) return null;
  return open(Buffer.from(blob)).toString("utf8");
}

export async function encryptSecretAsync(plaintext: string | null | undefined): Promise<Buffer | null> {
  await kmsReady();
  return encryptSecret(plaintext);
}

export async function decryptSecretAsync(blob: Buffer | Uint8Array | null | undefined): Promise<string | null> {
  await kmsReady();
  return decryptSecret(blob);
}

/** True when a stored value should be re-encrypted under the active key. */
export function secretNeedsRotation(blob: Buffer | Uint8Array | null | undefined): boolean {
  if (!blob || blob.length < MIN_BLOB) return false;
  return needsRotation(Buffer.from(blob));
}

/** Re-encrypts a stored value under the active key, with a fresh data key. */
export function rotateSecret(blob: Buffer | Uint8Array | null | undefined): Buffer | null {
  if (!blob || blob.length < MIN_BLOB) return null;
  return reseal(Buffer.from(blob));
}

// ---------------------------------------------------------------------------
// ULID. Generated in the database by app.ulid() for rows, and here for anything
// that needs an identifier before it reaches Postgres — an idempotency key, a
// storage path, a job payload.
// ---------------------------------------------------------------------------
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function ulid(at: number = Date.now()): string {
  let ts = at;
  let out = "";
  for (let i = 0; i < 10; i++) {
    out = CROCKFORD[ts % 32] + out;
    ts = Math.floor(ts / 32);
  }
  const rand = randomBytes(16);
  for (let i = 0; i < 16; i++) out += CROCKFORD[rand[i] % 32];
  return out;
}

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** Validates an identifier before it reaches a char(26) column or a path. */
export function isUlid(value: unknown): value is string {
  return typeof value === "string" && ULID_RE.test(value);
}
