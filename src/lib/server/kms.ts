import "server-only";
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { env } from "./env";

/**
 * Envelope encryption. §4.5, §20.1, NFR-030, NFR-033
 *
 * Every record gets its own random 256-bit data key (DEK). The record is
 * encrypted with the DEK (AES-256-GCM), and the DEK is encrypted — "wrapped" —
 * under a key-encryption key (KEK) held by a key-management provider. The
 * stored blob carries the wrapped DEK and the KEK's id, never a usable key:
 *
 *   0x02 | idLen | keyId | wrappedLen(u16) | wrappedDek | iv | tag | ciphertext
 *                                           └ iv|tag|enc under the KEK ┘
 *
 * The header (everything before the data iv) is the data cipher's additional
 * authenticated data, so a blob cannot be re-pointed at another key id or have
 * its wrapped key swapped without failing authentication.
 *
 * What this buys over the previous scheme — one AES key, sha256(KMS_KEY_ID),
 * for every record:
 *   * rotation: a new KEK is added and made active; old blobs still open under
 *     their recorded key id, and `reseal` re-encrypts them under the new one
 *     (maintenance.kms_rotate walks every encrypted column);
 *   * custody: with a cloud provider the KEK material is obtained from the KMS
 *     and never appears in configuration;
 *   * blast radius: a leaked DEK exposes one record.
 *
 * Version 1 blobs (0x01 | iv | tag | ciphertext under sha256(KMS_KEY_ID)) still
 * decrypt, so nothing already stored is stranded; `needsRotation` reports them.
 *
 * Providers. `KMS_PROVIDER=local` (the default) takes key material from the
 * environment — KMS_MASTER_KEYS ("id:base64,id:base64", 32 bytes each) and
 * KMS_ACTIVE_KEY_ID — plus a key derived with HKDF from KMS_KEY_ID under the id
 * "kms-key-id", which is what a deployment that sets nothing else uses. A cloud
 * KMS implements `KmsProvider` and calls `registerKmsProvider`; its `loadKey`
 * would unwrap each KEK through the KMS once at start-up (`kmsReady()`), after
 * which every call here is synchronous — which is what keeps crypto.ts's
 * existing synchronous API unchanged for its callers.
 */

export class KmsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KmsError";
  }
}

export interface KmsProvider {
  readonly name: string;
  /** The key id new data keys are wrapped under. */
  activeKeyId(): string;
  /** Every key id this provider can supply, active first. */
  keyIds(): string[];
  /** 32 bytes of key-encryption key material for `id`. */
  loadKey(id: string): Buffer | Promise<Buffer>;
}

export type KmsProviderFactory = () => KmsProvider;

const FORMAT_V1 = 0x01;
const FORMAT_V2 = 0x02;
const IV = 12;
const TAG = 16;
const KEY_ID_RE = /^[A-Za-z0-9._-]{1,32}$/;
export const DERIVED_KEY_ID = "kms-key-id";

// ---------------------------------------------------------------------------
// Local provider — key material from the environment, fully implemented.
// ---------------------------------------------------------------------------

/** "k2:BASE64,k3:HEX" → id → 32-byte key. Throws on anything malformed. */
export function parseMasterKeys(raw: string | undefined): Map<string, Buffer> {
  const keys = new Map<string, Buffer>();
  if (!raw) return keys;
  for (const entry of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const idx = entry.indexOf(":");
    if (idx <= 0) throw new KmsError("KMS_MASTER_KEYS entries are id:material pairs.");
    const id = entry.slice(0, idx);
    const material = entry.slice(idx + 1).trim();
    if (!KEY_ID_RE.test(id)) throw new KmsError(`KMS_MASTER_KEYS key id "${id}" is not [A-Za-z0-9._-]{1,32}.`);
    if (id === DERIVED_KEY_ID) throw new KmsError(`"${DERIVED_KEY_ID}" is reserved for the key derived from KMS_KEY_ID.`);
    const key = /^[0-9a-f]{64}$/i.test(material)
      ? Buffer.from(material, "hex")
      : Buffer.from(material.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    if (key.length !== 32) throw new KmsError(`KMS_MASTER_KEYS key "${id}" must be 32 bytes (base64 or 64 hex characters).`);
    keys.set(id, key);
  }
  return keys;
}

function kmsKeyIdOrNull(): string | null {
  try {
    return env.kmsKey;
  } catch {
    return null;
  }
}

function deriveFromPassphrase(passphrase: string): Buffer {
  return Buffer.from(hkdfSync("sha256", passphrase, "wiss/kms/local/v2", `kek:${DERIVED_KEY_ID}`, 32));
}

function localProvider(): KmsProvider {
  const explicit = parseMasterKeys(env.kmsMasterKeys);
  const passphrase = kmsKeyIdOrNull();
  const ids = [...explicit.keys()];
  if (passphrase) ids.push(DERIVED_KEY_ID);
  if (!ids.length) {
    throw new KmsError(
      "No key material: set KMS_KEY_ID, or KMS_MASTER_KEYS with KMS_ACTIVE_KEY_ID. See .env.example.",
    );
  }
  const active = env.kmsActiveKeyId ?? ids[0];
  if (!ids.includes(active)) {
    throw new KmsError(`KMS_ACTIVE_KEY_ID "${active}" is not one of the configured keys (${ids.join(", ")}).`);
  }
  return {
    name: "local",
    activeKeyId: () => active,
    keyIds: () => [active, ...ids.filter((id) => id !== active)],
    loadKey(id) {
      const key = explicit.get(id) ?? (id === DERIVED_KEY_ID && passphrase ? deriveFromPassphrase(passphrase) : null);
      if (!key) throw new KmsError(`Key "${id}" is not configured. Was it removed from KMS_MASTER_KEYS before rotation finished?`);
      return key;
    },
  };
}

const factories = new Map<string, KmsProviderFactory>([["local", localProvider]]);

/** Registers a provider selectable with KMS_PROVIDER=<name>. Call before first use. */
export function registerKmsProvider(name: string, factory: KmsProviderFactory): void {
  factories.set(name, factory);
  resetKeyring();
}

// ---------------------------------------------------------------------------
// The keyring: the provider and every KEK loaded so far. On globalThis so a
// development hot reload does not re-derive or re-fetch on every edit.
// ---------------------------------------------------------------------------
interface Keyring {
  provider: KmsProvider;
  keys: Map<string, Buffer>;
  ready: Promise<void> | null;
}
const holder = globalThis as { __wissKeyring?: Keyring | null };

function keyring(): Keyring {
  if (holder.__wissKeyring) return holder.__wissKeyring;
  const factory = factories.get(env.kmsProvider);
  if (!factory) {
    throw new KmsError(
      `KMS_PROVIDER=${env.kmsProvider} has no registered implementation in this build. ` +
        `Use "local", or register the provider with registerKmsProvider().`,
    );
  }
  holder.__wissKeyring = { provider: factory(), keys: new Map(), ready: null };
  return holder.__wissKeyring;
}

/** Forgets the provider and every loaded key. Configuration changes and tests. */
export function resetKeyring(): void {
  if (holder.__wissKeyring) for (const key of holder.__wissKeyring.keys.values()) key.fill(0);
  holder.__wissKeyring = null;
}

/**
 * Loads every KEK the provider offers. A no-op after the first call. Required
 * before synchronous use with a provider whose `loadKey` is asynchronous; the
 * request wrapper (http.ts) and the job runner await it.
 */
export function kmsReady(): Promise<void> {
  let ring: Keyring;
  try {
    ring = keyring();
  } catch (err) {
    return Promise.reject(err);
  }
  ring.ready ??= (async () => {
    for (const id of ring.provider.keyIds()) {
      if (!ring.keys.has(id)) ring.keys.set(id, checkKey(id, await ring.provider.loadKey(id)));
    }
  })().catch((err) => {
    ring.ready = null; // let the next caller try again
    throw err;
  });
  return ring.ready;
}

function checkKey(id: string, key: Buffer): Buffer {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new KmsError(`Key "${id}" is not 32 bytes.`);
  return key;
}

function keyFor(id: string): Buffer {
  const ring = keyring();
  const cached = ring.keys.get(id);
  if (cached) return cached;
  const loaded = ring.provider.loadKey(id);
  if (loaded instanceof Promise) {
    loaded.catch(() => {}); // surfaced by kmsReady, not as an unhandled rejection
    throw new KmsError(`Key "${id}" is not loaded yet; await kmsReady() before synchronous use.`);
  }
  ring.keys.set(id, checkKey(id, loaded));
  return ring.keys.get(id)!;
}

function legacyKey(): Buffer {
  const passphrase = kmsKeyIdOrNull();
  if (!passphrase) throw new KmsError("A version-1 secret needs KMS_KEY_ID to decrypt.");
  return createHash("sha256").update(passphrase).digest();
}

// ---------------------------------------------------------------------------
// AES-256-GCM primitives
// ---------------------------------------------------------------------------
function gcmEncrypt(key: Buffer, plaintext: Buffer, aad: Buffer): Buffer {
  const iv = randomBytes(IV);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]);
}

function gcmDecrypt(key: Buffer, sealed: Buffer, aad: Buffer): Buffer {
  if (sealed.length < IV + TAG) throw new KmsError("Ciphertext is truncated.");
  const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, IV));
  decipher.setAAD(aad);
  decipher.setAuthTag(sealed.subarray(IV, IV + TAG));
  try {
    return Buffer.concat([decipher.update(sealed.subarray(IV + TAG)), decipher.final()]);
  } catch {
    throw new KmsError("Ciphertext failed authentication: wrong key, or the stored value was altered.");
  }
}

const wrapAad = (keyId: string) => Buffer.from(`wiss/dek/v2|${keyId}`, "utf8");

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

/** Encrypts under a fresh data key wrapped by the active KEK. `context` is bound as AAD. */
export function seal(plaintext: string | Buffer, context = ""): Buffer {
  const ring = keyring();
  const keyId = ring.provider.activeKeyId();
  const kek = keyFor(keyId);
  const dek = randomBytes(32);
  try {
    const wrapped = gcmEncrypt(kek, dek, wrapAad(keyId));
    const id = Buffer.from(keyId, "ascii");
    const len = Buffer.alloc(2);
    len.writeUInt16BE(wrapped.length);
    const header = Buffer.concat([Buffer.from([FORMAT_V2, id.length]), id, len, wrapped]);
    const body = typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : plaintext;
    const data = gcmEncrypt(dek, body, Buffer.concat([header, Buffer.from(context, "utf8")]));
    return Buffer.concat([header, data]);
  } finally {
    dek.fill(0);
  }
}

interface Parsed {
  version: 1 | 2;
  keyId: string | null;
  header: Buffer;
  wrapped: Buffer;
  data: Buffer;
}

function parse(blob: Buffer): Parsed {
  if (blob.length < 1) throw new KmsError("Empty ciphertext.");
  if (blob[0] === FORMAT_V1) {
    return { version: 1, keyId: null, header: blob.subarray(0, 1), wrapped: Buffer.alloc(0), data: blob.subarray(1) };
  }
  if (blob[0] !== FORMAT_V2) throw new KmsError(`Unknown ciphertext format ${blob[0]}.`);
  const idLen = blob[1];
  if (!idLen || blob.length < 2 + idLen + 2) throw new KmsError("Ciphertext header is truncated.");
  const keyId = blob.subarray(2, 2 + idLen).toString("ascii");
  const wrappedLen = blob.readUInt16BE(2 + idLen);
  const headerEnd = 2 + idLen + 2 + wrappedLen;
  if (blob.length < headerEnd + IV + TAG) throw new KmsError("Ciphertext is truncated.");
  return {
    version: 2,
    keyId,
    header: blob.subarray(0, headerEnd),
    wrapped: blob.subarray(2 + idLen + 2, headerEnd),
    data: blob.subarray(headerEnd),
  };
}

/** Decrypts a blob from `seal`, or a version-1 blob from before envelope encryption. */
export function open(blob: Buffer, context = ""): Buffer {
  const p = parse(blob);
  if (p.version === 1) {
    // v1 carried no AAD: 0x01 | iv | tag | ciphertext.
    const iv = p.data.subarray(0, IV);
    const tag = p.data.subarray(IV, IV + TAG);
    const decipher = createDecipheriv("aes-256-gcm", legacyKey(), iv);
    decipher.setAuthTag(tag);
    try {
      return Buffer.concat([decipher.update(p.data.subarray(IV + TAG)), decipher.final()]);
    } catch {
      throw new KmsError("Version-1 ciphertext failed authentication: KMS_KEY_ID has changed.");
    }
  }
  const dek = gcmDecrypt(keyFor(p.keyId!), p.wrapped, wrapAad(p.keyId!));
  try {
    return gcmDecrypt(dek, p.data, Buffer.concat([p.header, Buffer.from(context, "utf8")]));
  } finally {
    dek.fill(0);
  }
}

/** The format version and wrapping key id of a stored blob, without decrypting it. */
export function describe(blob: Buffer): { version: 1 | 2; keyId: string | null } {
  const p = parse(blob);
  return { version: p.version, keyId: p.keyId };
}

/** True when a blob is not sealed under the currently active key. */
export function needsRotation(blob: Buffer): boolean {
  const p = parse(blob);
  return p.version === 1 || p.keyId !== keyring().provider.activeKeyId();
}

/** Decrypts and re-encrypts under the active key with a fresh data key. */
export function reseal(blob: Buffer, context = ""): Buffer {
  const plain = open(blob, context);
  try {
    return seal(plain, context);
  } finally {
    plain.fill(0);
  }
}

/** What /health reports. Never key material. */
export function kmsStatus(): { provider: string; active_key_id: string | null; key_ids: string[]; configured: boolean; error?: string } {
  try {
    const ring = keyring();
    return {
      provider: ring.provider.name,
      active_key_id: ring.provider.activeKeyId(),
      key_ids: ring.provider.keyIds(),
      configured: true,
    };
  } catch (err) {
    return {
      provider: env.kmsProvider,
      active_key_id: null,
      key_ids: [],
      configured: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
