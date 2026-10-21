import "server-only";
import { withService } from "./db";
import { errorFields, log } from "./log";

/**
 * Audit log. Appendix 25.2, NFR-034.
 *
 * A closed vocabulary, for the same reason failure codes are closed: an audit
 * trail whose action names are free text cannot be queried, alerted on, or
 * shown to a customer asking who read their meeting.
 *
 * Retention: the table is partitioned by month, and maintenance.partitions
 * drops a partition only once its whole range is older than 13 months
 * (app.drop_expired_audit_partitions, 0042) — NFR-034 asks for at least 12.
 */
export const AUDIT_ACTIONS = [
  "session.viewed",
  "session.exported",
  "session.shared",
  "session.unshared",
  "session.deleted",
  "session.failed",
  "session.retried",
  "session.moved",
  "folder.deleted",
  "folder.access_changed",
  "transcript.edited",
  "summary.edited",
  "summary.regenerated",
  "media.signed_url_issued",
  "member.invited",
  "member.role_changed",
  "member.revoked",
  "member.joined",
  "member.declined",
  "integration.connected",
  "integration.disconnected",
  "settings.changed",
  "billing.plan_changed",
  "billing.topup",
  "billing.refunded",
  // [billing]
  "billing.auto_recharge",
  "billing.seats_changed",
  "billing.profile_changed",
  "billing.invoice_issued",
  /**
   * The terms and privacy policy accepted by pressing pay in the payment form
   * (POST /billing/checkout/consent). The consent record itself, so it is
   * written by auditStrict: a failed write fails the payment.
   */
  "billing.terms_accepted",
  "account.deleted",
  "data.exported",
  "consent.changed",
  "auth.signed_in",
  "auth.signed_out",
  "auth.password_changed",
  "auth.mfa_enabled",
  "auth.mfa_disabled",
  // [meetings]
  "summary.adopted",
  "media.downloaded",
  // [pipeline]
  "capture.consent_accepted",
  "capture.dispatch_missed",
  "session.cancelled",
  "vocabulary.changed",
  /** A meeting added, edited or deleted in Wiss from the rail's day panel (0046). */
  "calendar.event_created",
  "calendar.event_changed",
  "calendar.event_removed",
  // [assistant-delivery]
  "delivery.confirmed",
  "delivery.suppression_changed",
  "delivery.unsubscribed",
  "consent.deleted",
  // [account]
  "auth.email_verified",
  "auth.session_revoked",
  "auth.mfa_recovery_used",
  "account.purged",
  // [ops]
  /** A capture path created a session (dispatch, upload, record, calendar). */
  "session.created",
  /** The §21.2 purge destroyed a session's content; the record that it existed stays. */
  "session.purged",
  /** A signed URL for a finished export was issued — the download, as distinct from the request. */
  "export.downloaded",
  /** A signed URL for a knowledge-base document was issued. */
  "kb.url_issued",
  /** The NFR-047 retention sweep deleted a session's media and kept its transcript. */
  "media.expired",
  /** An operator changed a workspace feature flag (§22.3). */
  "feature_flag.changed",
  /** An operator replayed a dead-lettered job (§17.4). */
  "job.replayed",
  /** Stored secrets were re-encrypted under a new key (§4.5). */
  "keys.rotated",
  /** An operator sent the summary template to a number of their choosing, to test WhatsApp delivery. */
  "whatsapp.test_sent",
  /** An operator armed or disarmed raw live-snapshot capture (diagnostics/live-capture.ts). */
  "ops.live_capture_armed",
  "ops.live_capture_disarmed",
  /** An operator started a recogniser bake-off on stored meetings (diagnostics/bakeoff.ts). */
  "ops.asr_bakeoff_started",
  // [admin] A platform admin opened the operator dashboard (api/admin.ts).
  "admin.panel_viewed",
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export interface AuditEntry {
  workspaceId?: string | null;
  actorUserId?: string | null;
  action: AuditAction;
  targetType?: string | null;
  targetId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  metadata?: Record<string, unknown>;
}

/** The insert itself, shared by both writers. */
async function insertAudit(entry: AuditEntry): Promise<void> {
  // Service pool: insert-only; tenant columns come from the resolved principal or session.
  await withService((db) =>
    // The API role holds insert-only rights on this table (0007), so a
    // compromised request path can add to the trail but never rewrite it.
    db.query(
      `insert into app.audit_log
         (workspace_id, actor_user_id, action, target_type, target_id, ip, user_agent, metadata)
       values ($1,$2,$3,$4,$5,$6::inet,$7,$8)`,
      [
        entry.workspaceId ?? null,
        entry.actorUserId ?? null,
        entry.action,
        entry.targetType ?? null,
        entry.targetId ?? null,
        entry.ip || null,
        entry.userAgent ?? null,
        JSON.stringify(entry.metadata ?? {}),
      ],
    ),
  );
}

/**
 * Writes an audit row.
 *
 * Never throws into the caller: an audit write that fails must not turn a
 * successful user action into a 500. It is logged loudly instead, because a
 * silently missing audit trail is its own incident.
 */
export async function audit(entry: AuditEntry): Promise<void> {
  try {
    await insertAudit(entry);
  } catch (err) {
    // Redacted: a failed insert's error can echo the row's metadata.
    log.error("audit write failed", {
      action: entry.action,
      workspace_id: entry.workspaceId ?? null,
      target_id: entry.targetId ?? null,
      err: errorFields(err),
    });
  }
}

/**
 * Writes an audit row that IS the record of something — a consent — and so
 * throws when it cannot be written. The action it records must not go ahead
 * without it (the payment form does not confirm when this fails).
 */
export async function auditStrict(entry: AuditEntry): Promise<void> {
  try {
    await insertAudit(entry);
  } catch (err) {
    log.error("audit write failed", {
      action: entry.action,
      workspace_id: entry.workspaceId ?? null,
      target_id: entry.targetId ?? null,
      err: errorFields(err),
      strict: true,
    });
    throw err;
  }
}

/** Reads a workspace's trail. Admin-only at the route. */
export async function readAuditTrail(
  workspaceId: string,
  limit = 100,
): Promise<Record<string, unknown>[]> {
  // Tenant predicate: workspace_id = the caller's workspace (an admin-only route).
  return withService(async (db) => {
    const res = await db.query(
      `select id, actor_user_id, action, target_type, target_id, metadata, created_at
         from app.audit_log
        where workspace_id = $1
        order by created_at desc
        limit $2`,
      [workspaceId, limit],
    );
    return res.rows;
  });
}
