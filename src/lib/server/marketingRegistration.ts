import "server-only";
import { hmacHex, safeEqual } from "./crypto";
import { env } from "./env";

/** Opaque one-time signup marker, only issued after new account provisioning. */
export function registrationMarker(userId: string): string {
  return hmacHex(env.authSecret, `marketing-registration:${userId}`);
}
/** The CompleteRegistration event id, the same for the pixel and the Conversions API. */
export function registrationEventId(userId: string): string {
  return `registration-${registrationMarker(userId)}`;
}
export function confirmedRegistrationEvent(userId: string, marker?: string): string | null {
  if (!marker || !safeEqual(marker, registrationMarker(userId))) return null;
  return registrationEventId(userId);
}
