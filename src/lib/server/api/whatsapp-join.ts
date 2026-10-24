import "server-only";
import { route } from "../http";
import { requireWriter, requireVerifiedIdentity } from "../auth";
import { withService, withServiceTx } from "../db";
import { newToken, decryptSecret } from "../crypto";
import { maskPhone } from "@/lib/phone";
import { env } from "../env";
import { problem } from "../problem";
import { WISS_WHATSAPP_NUMBER } from "../whatsapp-join";
import { RECORDING_CONSENT_VERSION } from "@/lib/recording-consent";

export const GET_whatsappJoin = route(async ({principal}) => {
  // Tenant predicate: binding is restricted to the authenticated principal.userId.
  const binding = await withService(db=>db.maybe<{phone_enc:Buffer;workspace_id:string}>(
    "select phone_enc,workspace_id from app.whatsapp_join_bindings where user_id = $1",[principal.userId]));
  const phone = binding ? decryptSecret(binding.phone_enc) : null;
  return { available:env.whatsappProvider === "meta" && !!env.whatsappAppSecret && !!env.whatsappToken && !!env.whatsappPhoneId,
    connected:!!binding, phone_masked:phone ? maskPhone(phone) : null,
    current_workspace:binding?.workspace_id === principal.workspaceId,
    chat_url:`https://wa.me/${WISS_WHATSAPP_NUMBER}` };
});
export const POST_whatsappJoin = route(async ({principal}) => {
  requireWriter(principal);
  await requireVerifiedIdentity(principal);
  if (env.whatsappProvider !== "meta" || !env.whatsappAppSecret || !env.whatsappToken || !env.whatsappPhoneId) throw problem.notConfigured("WhatsApp meeting commands");
  const {token,hash} = newToken();
  // Tenant predicate: only the authenticated principal.userId owns these records.
  await withServiceTx(async db=>{
    const user = await db.maybe<{accepted:Date|null;version:string|null}>(
      "select recording_consent_accepted_at as accepted,recording_consent_version as version from app.users where id = $1 and deleted_at is null",[principal.userId]);
    if (!user?.accepted || user.version !== RECORDING_CONSENT_VERSION) throw problem.consentRequired(RECORDING_CONSENT_VERSION);
    await db.query(`insert into app.whatsapp_join_challenges(token_hash,user_id,workspace_id,expires_at)
      values($1,$2,$3,now()+interval '10 minutes') on conflict(user_id) do update
      set token_hash=excluded.token_hash,workspace_id=excluded.workspace_id,expires_at=excluded.expires_at`,[hash,principal.userId,principal.workspaceId]);
  });
  return {connect_url:`https://wa.me/${WISS_WHATSAPP_NUMBER}?text=${encodeURIComponent(`WISS CONNECT ${token}`)}`};
},{idempotent:false,rateLimit:{limit:6,windowSeconds:600}});
export const DELETE_whatsappJoin = route(async ({principal}) => {
  // Tenant predicate: only the authenticated principal.userId owns these records.
  await withServiceTx(async db=>{
    await db.query("delete from app.whatsapp_join_bindings where user_id = $1",[principal.userId]);
    await db.query("delete from app.whatsapp_join_challenges where user_id = $1",[principal.userId]);
  });
  return {connected:false};
});
