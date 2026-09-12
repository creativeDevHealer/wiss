// Configuration before the modules read it — must stay the first import.
import "./env/kms";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import * as kms from "../../src/lib/server/kms";
import * as crypto from "../../src/lib/server/crypto";

function reset(env: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  kms.resetKeyring();
}

/** A secret as the pre-envelope code wrote it: 0x01 | iv | tag | ciphertext under sha256(KMS_KEY_ID). */
function legacyBlob(plaintext: string, passphrase: string): Buffer {
  const key = createHash("sha256").update(passphrase).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from([1]), iv, cipher.getAuthTag(), enc]);
}

test("seal and open round-trip, with a fresh data key every time", () => {
  reset({});
  const a = kms.seal("ya29.refresh-token");
  const b = kms.seal("ya29.refresh-token");
  assert.notDeepEqual(a, b);
  assert.equal(kms.open(a).toString("utf8"), "ya29.refresh-token");
  assert.deepEqual(kms.describe(a), { version: 2, keyId: kms.DERIVED_KEY_ID });
  assert.equal(kms.needsRotation(a), false);
});

test("a tampered blob fails authentication instead of decrypting to garbage", () => {
  reset({});
  const blob = kms.seal("+972501234567");
  for (const at of [3, 2 + 10 + 2 + 5, blob.length - 1]) {
    const bad = Buffer.from(blob);
    bad[at] ^= 0x01;
    assert.throws(() => kms.open(bad), /authentication|truncated|format|Key/);
  }
});

test("the header is bound: a blob cannot be re-pointed at another key id", () => {
  reset({});
  const blob = kms.seal("x");
  const bad = Buffer.from(blob);
  bad[2] = "l".charCodeAt(0); // "kms-key-id" → "lms-key-id"
  assert.throws(() => kms.open(bad));
});

test("context is additional authenticated data", () => {
  reset({});
  const blob = kms.seal("token", "integration:google");
  assert.equal(kms.open(blob, "integration:google").toString(), "token");
  assert.throws(() => kms.open(blob, "integration:zoom"), /authentication/);
});

test("secrets written before envelope encryption still decrypt, and are due for rotation", () => {
  reset({});
  const old = legacyBlob("old-token", "unit-test-passphrase");
  assert.equal(kms.open(old).toString(), "old-token");
  assert.equal(kms.needsRotation(old), true);
  const rotated = kms.reseal(old);
  assert.equal(kms.describe(rotated).version, 2);
  assert.equal(kms.open(rotated).toString(), "old-token");
});

test("rotation: a new active key; old blobs still open and are resealed onto it", () => {
  reset({});
  const before = kms.seal("rotate-me");
  const k2 = randomBytes(32).toString("base64");
  reset({ KMS_MASTER_KEYS: `k2:${k2}`, KMS_ACTIVE_KEY_ID: "k2" });
  assert.equal(kms.needsRotation(before), true);
  assert.equal(kms.open(before).toString(), "rotate-me");
  const after = kms.reseal(before);
  assert.deepEqual(kms.describe(after), { version: 2, keyId: "k2" });
  assert.equal(kms.needsRotation(after), false);
  // Once the old key's material is gone, only rotated blobs open.
  reset({ KMS_KEY_ID: undefined, KMS_MASTER_KEYS: `k2:${k2}`, KMS_ACTIVE_KEY_ID: "k2" });
  assert.equal(kms.open(after).toString(), "rotate-me");
  assert.throws(() => kms.open(before), /not configured|kms-key-id/i);
  reset({ KMS_KEY_ID: "unit-test-passphrase", KMS_MASTER_KEYS: undefined, KMS_ACTIVE_KEY_ID: undefined });
});

test("master-key configuration is validated, not trusted", () => {
  assert.throws(() => kms.parseMasterKeys("k1:tooshort"), /32 bytes/);
  assert.throws(() => kms.parseMasterKeys(`kms-key-id:${randomBytes(32).toString("base64")}`), /reserved/);
  assert.throws(() => kms.parseMasterKeys("no-colon"), /id:material/);
  const hex = randomBytes(32).toString("hex");
  assert.equal(kms.parseMasterKeys(`a:${hex}`).get("a")?.length, 32);
  reset({ KMS_MASTER_KEYS: `a:${hex}`, KMS_ACTIVE_KEY_ID: "missing" });
  assert.throws(() => kms.seal("x"), /not one of the configured keys/);
  reset({ KMS_MASTER_KEYS: undefined, KMS_ACTIVE_KEY_ID: undefined });
});

test("status reports key ids, never key material", () => {
  reset({});
  const status = kms.kmsStatus();
  assert.equal(status.configured, true);
  assert.equal(status.active_key_id, kms.DERIVED_KEY_ID);
  assert.doesNotMatch(JSON.stringify(status), /unit-test-passphrase/);
});

test("crypto.ts keeps its API: encryptSecret / decryptSecret, null in, null out", async () => {
  reset({});
  assert.equal(crypto.encryptSecret(null), null);
  assert.equal(crypto.encryptSecret(""), null);
  assert.equal(crypto.decryptSecret(null), null);
  const blob = crypto.encryptSecret("+972501234567");
  assert.ok(blob);
  assert.equal(crypto.decryptSecret(blob), "+972501234567");
  assert.equal(await crypto.decryptSecretAsync(await crypto.encryptSecretAsync("a")), "a");
  const legacy = legacyBlob("legacy", "unit-test-passphrase");
  assert.equal(crypto.decryptSecret(legacy), "legacy");
  assert.equal(crypto.secretNeedsRotation(legacy), true);
  assert.equal(crypto.decryptSecret(crypto.rotateSecret(legacy)), "legacy");
});
