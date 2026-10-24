/** Israeli mobile OTP input. No phone from profile metadata is proof of identity. */
export function normalizeIsraeliPhone(value: string): string | null {
  const clean = value.trim().replace(/[\s()\-]/g, "");
  if (/^05\d{8}$/.test(clean)) return "+972" + clean.slice(1);
  if (/^\+?9725\d{8}$/.test(clean)) return "+" + clean.replace(/^\+/, "");
  return null;
}
/** Internal key for legacy NOT NULL email columns; never a deliverable address. */
export function phoneAccountEmail(authId: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(authId)) throw new Error("Invalid auth identity");
  return `${authId}@phone.wiss.invalid`;
}
export function isPhoneAccountEmail(email: string): boolean {
  return email.toLowerCase().endsWith("@phone.wiss.invalid");
}
export function deliverableAccountEmail(email: string): string | undefined {
  return email && !isPhoneAccountEmail(email) ? email : undefined;
}
export function phoneProven(user: { phone?: string; phone_confirmed_at?: string }): boolean {
  return !!user.phone && !!user.phone_confirmed_at && Number.isFinite(Date.parse(user.phone_confirmed_at));
}
