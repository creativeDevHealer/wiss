import "server-only";
import { withService, withServiceTx } from "../db";
import { QUEUES } from "../jobs";
import { decryptSecret } from "../crypto";
import { notify } from "../notify";
import { audit } from "../audit";
import { phoneLookupHash } from "../phone";
import { applyWhatsappJoin } from "../whatsapp-join";
import { getAccessToken, revokeUpstream, type Kind } from "../api/integrations";
import type { Handler, HandlerMap } from "./types";

/**
 * Integration health, upstream revocation retries, and inbound platform events.
 * §15.1, §15.4, §17.5, FR-INT-004/005/013, FR-DLV-023
 */

const LABEL: Record<string, string> = { google_calendar: "Google Calendar", zoom: "Zoom", microsoft: "Microsoft Teams" };
const WARN_WITHIN_SECONDS = 3 * 86_400;

/**
 * Hourly. Every active connection nearing expiry — all kinds, including the
 * ones with a refresh token (the previous check skipped those, i.e. Google):
 *
 *   renewable     refreshed now; a refusal marks it revoked and notifies
 *                 (getAccessToken). A transient failure close to expiry warns.
 *   not renewable warned once (integration.expiring) before it lapses, and
 *                 marked expired with a notification when it does.
 *
 * Then retries upstream revocations that failed at disconnect time.
 */
const checkIntegrationHealth: Handler = async () => {
  const expiring = await withService((db) =>
    // tenancy: exempt — integration health sweep; each row carries its own user and workspace.
    db.query<{
      id: string;
      user_id: string;
      workspace_id: string;
      kind: Kind;
      token_expires_at: Date;
      renewable: boolean;
      expiry_warned_at: Date | null;
    }>(
      `select id, user_id, workspace_id, kind, token_expires_at,
              refresh_token_enc is not null as renewable, expiry_warned_at
         from app.integrations
        where status = 'active' and kind in ('google_calendar','zoom','microsoft')
          and token_expires_at is not null
          and token_expires_at < now() + make_interval(secs => $1)
        order by token_expires_at
        limit 200`,
      [WARN_WITHIN_SECONDS],
    ),
  );

  let refreshed = 0;
  let warned = 0;
  let lapsed = 0;
  for (const integration of expiring.rows) {
    const expiresIn = integration.token_expires_at.getTime() - Date.now();
    const token = await getAccessToken(integration.id, { minValiditySeconds: integration.renewable ? WARN_WITHIN_SECONDS : 60 });
    if (token && integration.renewable) {
      refreshed++;
      continue;
    }
    if (!token && expiresIn <= 0) {
      // getAccessToken marked it expired or revoked and notified the owner.
      lapsed++;
      continue;
    }
    const warnNow = integration.renewable ? expiresIn < 86_400_000 : true;
    if (warnNow && !integration.expiry_warned_at) {
      await notify(integration.user_id, {
        kind: "failed",
        title: "integration.expiring",
        body: LABEL[integration.kind] ?? integration.kind,
        workspaceId: integration.workspace_id,
      });
      await withService((db) =>
        // Tenant predicate: the integration's primary key from the sweep row.
        db.query("update app.integrations set expiry_warned_at = now() where id = $1", [integration.id]),
      );
      warned++;
    }
  }

  // FR-INT-004: a grant the user removed must not stay live at the provider.
  const due = await withService((db) =>
    // tenancy: exempt — retry sweep over failed upstream revocations; each row carries its own tenant.
    db.query<{ id: string; kind: Kind; token_enc: Buffer; token_type: "access" | "refresh"; attempts: number }>(
      `select id, kind, token_enc, token_type, attempts from app.pending_revocations
        where next_attempt_at <= now() order by created_at limit 25`,
    ),
  );
  let revoked = 0;
  for (const pending of due.rows) {
    const value = decryptSecret(pending.token_enc);
    const result = value ? await revokeUpstream(pending.kind, { value, type: pending.token_type }) : { ok: true };
    if (result.ok || pending.attempts + 1 >= 12) {
      if (!result.ok) {
        console.error(JSON.stringify({ level: "error", msg: "upstream revocation abandoned", id: pending.id, kind: pending.kind }));
      }
      // Tenant predicate: the pending revocation's primary key.
      await withService((db) => db.query("delete from app.pending_revocations where id = $1", [pending.id]));
      if (result.ok) revoked++;
    } else {
      // Tenant predicate: the pending revocation's primary key.
      await withService((db) =>
        db.query(
          `update app.pending_revocations
              set attempts = attempts + 1, last_error = $2,
                  next_attempt_at = now() + make_interval(secs => least(86400, 600 * power(2, attempts)::int))
            where id = $1`,
          [pending.id, "error" in result ? (result.error ?? null) : null],
        ),
      );
    }
  }

  return { examined: expiring.rows.length, refreshed, warned, lapsed, revocations_retried: due.rows.length, revoked };
};

/**
 * FR-DLV-023: STOP ends WhatsApp delivery at once and shows in the account's
 * settings (deliver_whatsapp off, consent revoked). Numbers are stored
 * encrypted, so they are found by keyed hash; consents from before the hash
 * column are matched by decryption and get their hash on the way past.
 */
async function optOutByHash(hash: string): Promise<string[]> {
  // Service pool: an inbound message has no user; the predicate is the number's keyed hash.
  return withServiceTx(async (db) => {
    const bindings = await db.query<{user_id:string}>("delete from app.whatsapp_join_bindings where phone_hash = $1 returning user_id",[hash]);
    const matched = new Set<string>(bindings.rows.map(r=>r.user_id));
    if (matched.size) await db.query("delete from app.whatsapp_join_challenges where user_id = any($1::char(26)[])",[[...matched]]);
    const byHash = await db.query<{ user_id: string }>(
      `update app.consents set revoked_at = now()
        where channel = 'whatsapp' and revoked_at is null and phone_hash = $1
        returning user_id`,
      [hash],
    );
    for (const r of byHash.rows) matched.add(r.user_id);

    const legacy = await db.query<{ id: string; user_id: string; phone_e164_enc: Buffer | null }>(
      `select id, user_id, phone_e164_enc from app.consents
        where channel = 'whatsapp' and revoked_at is null and phone_hash is null`,
    );
    for (const row of legacy.rows) {
      const phone = decryptSecret(row.phone_e164_enc);
      if (!phone) continue;
      const rowHash = phoneLookupHash(phone);
      if (rowHash === hash) {
        await db.query("update app.consents set revoked_at = now(), phone_hash = $2 where id = $1", [row.id, rowHash]);
        matched.add(row.user_id);
      } else {
        await db.query("update app.consents set phone_hash = $2 where id = $1", [row.id, rowHash]);
      }
    }

    if (matched.size) {
      await db.query(
        `update app.user_preferences set deliver_whatsapp = false, updated_at = now()
          where user_id = any($1::char(26)[])`,
        [[...matched]],
      );
    }
    return [...matched];
  });
}

/** integrations.webhook — a recorded Zoom deauthorisation or WhatsApp STOP, applied once. */
const applyIntegrationWebhook: Handler = async (payload) => {
  const eventId = String(payload.webhook_event_id ?? "");
  const event = await withService((db) =>
    // Tenant predicate: the webhook event's primary key; it names no tenant until resolved below.
    db.maybe<{ id: string; provider: string; payload: Record<string, unknown>; applied_at: Date | null }>(
      "select id, provider, payload, applied_at from app.webhook_events where id = $1 and provider in ('zoom','whatsapp')",
      [eventId],
    ),
  );
  if (!event) return { skipped: "event_gone" };
  if (event.applied_at) return { skipped: "applied" };

  if (event.provider === "whatsapp" && event.payload.kind === "join_command") return applyWhatsappJoin(eventId);

  let outcome: Record<string, unknown> = {};
  if (event.provider === "zoom" && event.payload.event === "app_deauthorized" && typeof event.payload.user_id === "string") {
    const zoomUserId = event.payload.user_id;
    const removed = await withServiceTx(async (db) => {
      // Service pool: the event names a Zoom account, not one of our users; each removal is scoped to the rows it finds.
      const rows = await db.query<{ id: string; user_id: string; workspace_id: string }>(
        "select id, user_id, workspace_id from app.integrations where kind = 'zoom' and external_user_id = $1",
        [zoomUserId],
      );
      for (const r of rows.rows) {
        await db.query("delete from app.calendar_events where integration_id = $1 and user_id = $2", [r.id, r.user_id]);
        await db.query("delete from app.integrations where id = $1 and user_id = $2", [r.id, r.user_id]);
      }
      return rows.rows;
    });
    for (const r of removed) {
      await audit({
        actorUserId: r.user_id,
        workspaceId: r.workspace_id,
        action: "integration.disconnected",
        metadata: { kind: "zoom", via: "zoom_deauthorization" },
      });
      await notify(r.user_id, { kind: "failed", title: "integration.revoked", body: "Zoom", workspaceId: r.workspace_id });
    }
    outcome = { removed: removed.length };
  } else if (event.provider === "whatsapp" && event.payload.kind === "stop" && typeof event.payload.phone_hash === "string") {
    const users = await optOutByHash(event.payload.phone_hash);
    for (const userId of users) {
      await audit({
        actorUserId: userId,
        action: "consent.changed",
        metadata: { channel: "whatsapp", granted: false, via: "stop_reply" },
      });
    }
    outcome = { opted_out: users.length };
  }

  await withService((db) =>
    // Tenant predicate: the webhook event's primary key.
    db.query("update app.webhook_events set applied_at = now() where id = $1", [event.id]),
  );
  return outcome;
};

export const integrationHandlers: HandlerMap = {
  [QUEUES.integrationHealth]: { run: checkIntegrationHealth },
  [QUEUES.integrationWebhook]: { run: applyIntegrationWebhook },
};
