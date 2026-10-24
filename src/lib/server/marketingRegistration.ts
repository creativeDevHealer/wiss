import "server-only";
import { hmacHex, safeEqual } from "./crypto";
import { env } from "./env";

/** Opaque one-time signup marker, only issued after new account provisioning. */
export function registrationMarker(userId: string): string {
  return hmacHex(env.authSecret, `marketing-registration:${userId}`);
}
export function confirmedRegistrationEvent(userId: string, verified: boolean, marker?: string): string | null {
  if (!verified || !marker || !safeEqual(marker, registrationMarker(userId))) return null;
  return `registration-${marker}`;
}
