import { Webhook } from 'https://esm.sh/standardwebhooks@1.0.0';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.101.0';

const fail = (status: number, message: string) => new Response(JSON.stringify({ error: { http_code: status, message } }), {
  status, headers: { 'Content-Type': 'application/json' },
});

Deno.serve(async (request: Request) => {
  if (request.method !== 'POST') return fail(405, 'Method not allowed');
  const secret = Deno.env.get('SEND_SMS_HOOK_SECRET');
  if (!secret) return fail(503, 'SMS unavailable');
  let payload: { user: { phone: string }; sms: { otp: string; phone?: string } };
  try {
    // Supabase Auth signs the raw body. Never trust a client-supplied OTP.
    payload = new Webhook(secret.replace(/^v1,whsec_/, '')).verify(
      await request.text(), Object.fromEntries(request.headers),
    ) as typeof payload;
  } catch { return fail(401, 'Invalid signature'); }
  const phone = '+' + String(payload?.sms?.phone ?? payload?.user?.phone ?? '').replace(/^\+/, '');
  const otp = payload?.sms?.otp;
  if (!/^\+9725\d{8}$/.test(phone) || !/^\d{6}$/.test(otp)) return fail(400, 'Unsupported destination');
  if (Deno.env.get('WISS_SMS_ENABLED') !== 'true') return fail(503, 'SMS unavailable');
  const key = Deno.env.get('SMS4FREE_KEY');
  const user = Deno.env.get('SMS4FREE_USER');
  const pass = Deno.env.get('SMS4FREE_PASS');
  const sender = Deno.env.get('SMS4FREE_SENDER');
  const salt = Deno.env.get('PHONE_AUTH_HASH_SECRET');
  const url = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!key || !user || !pass || !sender || !salt || !url || !serviceKey) return fail(503, 'SMS unavailable');
  try {
    const hmacKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(salt), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const hash = Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(phone))))
      .map(b => b.toString(16).padStart(2, '0')).join('');
    const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(1500) }) } });
    const { data, error } = await db.rpc('reserve_phone_sms', {
      phone_hash: hash, request_id: request.headers.get('webhook-id') ?? '',
    });
    if (error || data !== true) return fail(429, 'SMS limit reached. Try later.');
    // One Hebrew SMS segment. No OTP/phone/provider secrets in logs or error bodies.
    const response = await fetch('https://api.sms4free.co.il/ApiSMS/v2/SendSMS', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2500),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, user, pass, sender, recipient: '0' + phone.slice(4), msg: `קוד הכניסה שלך ל-Wiss: ${otp}. אין לשתף אותו.` }),
    });
    const result = await response.json();
    if (!response.ok || typeof result.status !== 'number' || result.status <= 0) return fail(502, 'SMS provider unavailable');
    return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
  } catch { return fail(503, 'SMS unavailable. Try again later.'); }
});
