import "server-only";
import { withService, withServiceTx, lockWorkspace, type Db } from "./db";
import { encryptSecret, decryptSecret, hashToken } from "./crypto";
import { phoneLookupHash } from "./phone";
import { findMeetingLinks } from "./meetingLinks";
import { findLiveBotSession } from "./api/capture";
import { hold } from "./quota";
import { enqueue, drainSoon, idempotencyKey, QUEUES } from "./jobs";
import { ProblemError, problem } from "./problem";
import { capabilities, env } from "./env";
import { RECORDING_CONSENT_VERSION } from "../recording-consent";
import { sendWhatsappReply } from "./adapters/delivery";

export const WISS_WHATSAPP_NUMBER = "972559899532";
export function whatsappCommand(body: string) {
  const connect = /^WISS CONNECT ([A-Za-z0-9_-]{43})$/i.exec(body.trim());
  if (connect) return { kind: "connect" as const, token: connect[1] };
  const links = findMeetingLinks(body);
  if (links.length === 1) return { kind: "join" as const, target: links[0] };
  return { kind: links.length > 1 ? "multiple" as const : "help" as const };
}
export function freshWhatsappCommand(at: Date, now = Date.now()): boolean {
  const age = now - at.getTime();
  return Number.isFinite(age) && age >= -60_000 && age <= 300_000;
}

/** No user-selected phone is an identity. Only a signed inbound message paired
 * with a short-lived challenge from the authenticated app creates a binding. */
export async function processWhatsappJoinCommand(db: Db, eventId: string, phone: string, body: string) {
  const hash = phoneLookupHash(phone);
  await db.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`wa-join:${hash}`]);
  const command = whatsappCommand(body);
  const count = await db.one<{ n: number }>(`select count(*)::int as n from app.webhook_events
    where provider = 'whatsapp' and event_type = 'join_command'
      and payload->>'phone_hash' = $1 and occurred_at > now() - interval '1 minute'`, [hash]);
  if (count.n > 6) return { reply: "נשלחו הרבה בקשות. אפשר לנסות שוב בעוד דקה." };

  if (command.kind === "connect") {
    const challenge = await db.maybe<{ user_id: string; workspace_id: string }>(
      `delete from app.whatsapp_join_challenges where token_hash = $1 and expires_at > now()
       returning user_id, workspace_id`, [hashToken(command.token)]);
    if (!challenge) return { reply: "קישור החיבור פג תוקף. פתחו חיבור חדש בהגדרות Wiss." };
    const collision = await db.maybe<{ user_id: string }>(
      "select user_id from app.whatsapp_join_bindings where phone_hash = $1", [hash]);
    if (collision && collision.user_id !== challenge.user_id) return { reply: "המספר כבר מחובר לחשבון Wiss אחר. יש לנתק אותו שם לפני חיבור מחדש." };
    await db.query("delete from app.whatsapp_join_bindings where user_id = $1", [challenge.user_id]);
    await db.query(`insert into app.whatsapp_join_bindings (phone_hash,user_id,workspace_id,phone_enc)
      values ($1,$2,$3,$4)`, [hash, challenge.user_id, challenge.workspace_id, encryptSecret(phone)]);
    return { reply: "הוואטסאפ חובר ל־Wiss ✓\nשלחו כאן קישור ל־Zoom, Google Meet או Teams כדי לצרף את הבוט מיד. יש לוודא את הסכמת המשתתפים להקלטה." };
  }
  if (command.kind === "multiple") return { reply: "נמצאו כמה פגישות. שלחו קישור אחד לפגישה שאליה לצרף את הבוט." };
  const binding = await db.maybe<{ user_id: string; workspace_id: string }>(
    "select user_id, workspace_id from app.whatsapp_join_bindings where phone_hash = $1", [hash]);
  if (!binding) return { reply: `כדי לצרף את Wiss לפגישות, חברו קודם את הוואטסאפ לחשבון:\n${env.appUrl}/settings?tab=integrations` };
  if (command.kind !== "join") return { reply: "שלחו קישור אחד ל־Zoom, Google Meet או Teams והבוט יצטרף לפגישה, בכפוף למכסה ולאישור הכניסה של המארח." };

  await lockWorkspace(db, binding.workspace_id);
  const account = await db.maybe<{
    max_session_seconds: number; features: Record<string, boolean>; language: "he" | "en";
    verified: boolean; consent: string | null; accepted: Date | null;
  }>(`select p.max_session_seconds,p.features,coalesce(pr.language,'he') as language,
      u.email_verified_at is not null as verified, u.recording_consent_version as consent,
      u.recording_consent_accepted_at as accepted
    from app.users u join app.memberships m on m.user_id = u.id
      and m.workspace_id = $2 and m.accepted_at is not null and m.revoked_at is null and m.role <> 'viewer'
    join app.workspaces w on w.id = m.workspace_id and w.deleted_at is null
    join app.plans p on p.code = w.plan_code
    left join app.user_preferences pr on pr.user_id = u.id
    where u.id = $1 and u.deleted_at is null`, [binding.user_id,binding.workspace_id]);
  if (!account || !account.verified) return { reply: "יש להתחבר לחשבון Wiss פעיל עם כתובת מייל מאומתת כדי לצרף בוט." };
  if (!account.accepted || account.consent !== RECORDING_CONSENT_VERSION) return { reply: `יש לאשר את תנאי ההקלטה במערכת לפני צירוף הבוט:\n${env.appUrl}` };
  if (!capabilities().bots || (!env.useStubProviders && env.botProvider === "browser" && command.target.platform !== "meet")) {
    return { reply: "הצטרפות לפגישה הזו אינה זמינה כרגע. נסו שוב דרך Wiss." };
  }
  const existing = await findLiveBotSession(db,binding.user_id,command.target,binding.workspace_id);
  let session = existing;
  if (!session) {
    // A savepoint keeps a rejected quota from leaving an orphan session or
    // aborting the outer transaction that saves the response to this command.
    await db.query("savepoint whatsapp_dispatch");
    try {
      session = await db.one<{ id: string; status: string; assistant_enabled: boolean }>(`insert into app.sessions
        (workspace_id,owner_user_id,title,source,platform,join_url,language,status,scheduled_at,assistant_enabled)
        values ($1,$2,$3,'bot',$4,$5,$6,'scheduled',now(),$7) returning id,status,assistant_enabled`,
        [binding.workspace_id,binding.user_id,"פגישה מ־WhatsApp",command.target.platform,
          command.target.meetingUrl,account.language,!!account.features?.assistant]);
      await hold(db,binding.workspace_id,session.id,account.max_session_seconds,true);
      await enqueue(db,QUEUES.captureDispatch,{session_id:session.id,workspace_id:binding.workspace_id},
        {key:idempotencyKey(QUEUES.captureDispatch,[session.id])});
      await db.query("release savepoint whatsapp_dispatch");
    } catch(err) {
      await db.query("rollback to savepoint whatsapp_dispatch");
      if (err instanceof ProblemError && err.code === "quota_exceeded") return {reply:`מכסת הפגישות או ההקלטה הזמינה נוצלה. הבוט לא נשלח.\n${env.appUrl}/pricing`};
      throw err;
    }
  }
  const assistant = !!account.features?.assistant && !!session.assistant_enabled;
  const destination = assistant ? `/live/${session.id}/float` : `/meetings/${session.id}`;
  const label = assistant ? "לפתיחת העוזר בזמן אמת בחשבון שלכם" : "לפתיחת עמוד הפגישה בחשבון שלכם";
  return { session_id: session.id, reply: `${existing ? "Wiss כבר בדרך או נמצא בפגישה." : "Wiss בדרך לפגישה."} ייתכן שהמארח יצטרך לאשר כניסה.\n${label}:\n${env.appUrl}${destination}` };
}

/** Job retries re-use the recorded session. Reply claim is committed BEFORE
 * sending: an ambiguous Meta timeout must never send duplicate replies. */
export async function applyWhatsappJoin(eventId: string) {
  // Tenant predicate: signed webhook eventId; identity is resolved by a verified phone binding.
  const response = await withServiceTx(async (db) => {
    const event = await db.maybe<{ payload: Record<string, unknown>; occurred_at: Date; applied_at: Date | null }>(
      "select payload,occurred_at,applied_at from app.webhook_events where id = $1 and provider = 'whatsapp' and event_type = 'join_command' for update", [eventId]);
    if (!event || event.applied_at) return null;
    if (Date.now() - new Date(event.occurred_at).getTime() > 300_000) {
      await db.query("update app.webhook_events set applied_at = now(), payload = payload - 'command_enc' where id = $1",[eventId]);
      return null;
    }
    const clear = decryptSecret(Buffer.from(String(event.payload.command_enc ?? ""),"base64"));
    if (!clear) throw problem.validation("Unreadable WhatsApp command");
    const { phone, body } = JSON.parse(clear) as { phone: string; body: string };
    const outcome = await processWhatsappJoinCommand(db,eventId,phone,body);
    await db.query(`update app.webhook_events set applied_at = now(),
      payload = (payload - 'command_enc') || $2::jsonb where id = $1`,
      [eventId,JSON.stringify({ session_id: "session_id" in outcome ? outcome.session_id : null, reply_claimed_at:new Date().toISOString() })]);
    return { phone, reply:outcome.reply, at:event.occurred_at, session_id:"session_id" in outcome ? outcome.session_id : null };
  });
  if (!response) return { skipped:"applied_or_expired" };
  if (response.session_id) drainSoon([QUEUES.captureDispatch]);
  try {
    await sendWhatsappReply({to:response.phone,text:response.reply,inboundAt:new Date(response.at)});
    // Tenant predicate: only the already claimed webhook eventId is updated.
    await withService(db=>db.query("update app.webhook_events set payload = payload || '{\"reply_sent\":true}'::jsonb where id = $1",[eventId]));
  } catch {
    // Tenant predicate: only the already claimed webhook eventId is updated.
    await withService(db=>db.query("update app.webhook_events set payload = payload || '{\"reply_failed\":true}'::jsonb where id = $1",[eventId]));
  }
  return { session_id:response.session_id };
}
