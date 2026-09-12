import "server-only";
import { hmacHex } from "./crypto";
import { env } from "./env";

/**
 * A keyed hash of an E.164 phone number, for finding a consent by number
 * without decrypting every row. FR-DLV-023.
 *
 * Keyed, not a plain SHA-256: the space of phone numbers is small enough to
 * enumerate, so an unkeyed hash would be reversible by anyone with the table.
 * The "phone:" prefix keeps this key's use apart from any other HMAC under it.
 */
export function phoneLookupHash(e164: string): string {
  return hmacHex(env.authSecret, `phone:${e164.trim()}`);
}
