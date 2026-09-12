/**
 * Phone numbers as people type them, into E.164. FR-DLV-021, FR-ONB-009
 *
 * The server stores and sends E.164 only. Users in Israel type local formats —
 * "050-123-4567", "0501234567", "972501234567", "+972 50 123 4567" — and a
 * form that rejects the first of those is a form that rejects most of its
 * users. Shared by client and server so both accept exactly the same inputs.
 */

const E164 = /^\+[1-9]\d{7,14}$/;

/** Returns the E.164 form, or null when the input cannot be a phone number. */
export function toE164(input: string, defaultCountryCode = "972"): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  // Keep a leading + and digits; drop spaces, dashes, dots, brackets.
  let s = trimmed.replace(/[^\d+]/g, "");
  if (s.indexOf("+") > 0) return null;
  if (s.startsWith("00")) s = `+${s.slice(2)}`;
  if (!s.startsWith("+")) {
    if (s.startsWith(defaultCountryCode)) s = `+${s}`;
    else if (s.startsWith("0")) s = `+${defaultCountryCode}${s.slice(1)}`;
    else return null;
  }
  // "+972 0 50…": a trunk zero kept after the country code.
  if (s.startsWith(`+${defaultCountryCode}0`)) s = `+${defaultCountryCode}${s.slice(defaultCountryCode.length + 2)}`;
  return E164.test(s) ? s : null;
}

/** An Israeli mobile number (+9725X…), which is what WhatsApp delivery expects. */
export function isIsraeliMobile(e164: string): boolean {
  return /^\+9725\d{8}$/.test(e164);
}

/** "+972501234567" → "050-123-4567" for display; other countries unchanged. */
export function formatPhone(e164: string): string {
  const m = e164.match(/^\+972(5\d)(\d{3})(\d{4})$/);
  return m ? `0${m[1]}-${m[2]}-${m[3]}` : e164;
}

/** Last four digits only, for surfaces that confirm a number without showing it. */
export function maskPhone(e164: string): string {
  return `•••${e164.slice(-4)}`;
}
