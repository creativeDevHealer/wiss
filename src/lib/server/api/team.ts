import "server-only";
import { audit } from "../audit";
import { INVITE_TTL_DAYS, PUBLIC_EMAIL_DOMAINS, emailDomain, requireAdmin, seatsUsedSql, type Principal } from "../auth";
import { withService, withServiceTx, withUser } from "../db";
import { field, publicRoute, readJson, route } from "../http";
import { enqueueNow, QUEUES } from "../jobs";
import { problem } from "../problem";

/**
 * Invitations, workspace switching, leaving, and the auto-join disclosure.
 * FR-TEA-001, FR-TEA-002, FR-TEA-003, FR-TEA-004, FR-TEA-007.
 *
 * An invitation is a membership row with accepted_at null — addressed to an
 * account (user_id) or, for someone without one yet, to an address
 * (invited_email, user_id null; 0033). Invitations expire seven days after they
 * were (last) sent; pending ones are visible to and revocable by the
 * workspace's admins (account.ts).
 *
 * Accepting and declining run on the service pool with an explicit predicate
 * on the caller: memberships_write admits only admins of the workspace, and a
 * person accepting an invitation is, by definition, not a member of it yet. §5.3
 */

const INVITE_TTL = `${INVITE_TTL_DAYS} days`;

/** GET /workspace/invitations — the ones addressed to me, still open. */
export const GET_invitations = route(async ({ principal }) => {
  // Tenant predicate: invitations addressed to the caller's id or verified email.
  const rows = await withService((db) =>
    db.query(
      `select m.id, m.role, m.invited_at, m.invited_at + interval '${INVITE_TTL}' as expires_at,
              w.id as workspace_id, w.name as workspace_name,
              inviter.display_name as invited_by_name
         from app.memberships m
         join app.workspaces w on w.id = m.workspace_id and w.deleted_at is null
         left join app.users inviter on inviter.id = m.invited_by
        where m.accepted_at is null and m.revoked_at is null
          and m.invited_at > now() - interval '${INVITE_TTL}'
          -- By address only once the address is proven: an account can exist
          -- before its email is confirmed, and an invitation to alice@corp must
          -- not be claimable by whoever signed up as alice@corp first.
          and (m.user_id = $1 or (m.user_id is null and m.invited_email = $2
               and exists (select 1 from app.users u where u.id = $1 and u.email_verified_at is not null)))
        order by m.invited_at desc`,
      [principal.userId, principal.email],
    ),
  );
  return { data: rows.rows };
});

/** The invitation, if it is open and addressed to this caller. */
async function openInvitation(
  db: Parameters<Parameters<typeof withServiceTx>[0]>[0],
  id: string,
  userId: string,
  email: string,
) {
  return db.maybe<{ id: string; workspace_id: string; role: string }>(
    `select id, workspace_id, role from app.memberships
      where id = $1 and accepted_at is null and revoked_at is null
        and invited_at > now() - interval '${INVITE_TTL}'
        and (user_id = $2 or (user_id is null and invited_email = $3
             and exists (select 1 from app.users u where u.id = $2 and u.email_verified_at is not null)))
      for update of memberships`,
    [id, userId, email],
  );
}

/** POST /workspace/invitations/:id/accept — joins, and switches into it. */
export async function acceptWorkspaceInvitation(principal: Principal, invitationId: string) {
  // Tenant predicate: an open invitation addressed to the caller (openInvitation).
  const workspaceId = await withServiceTx(async (db) => {
    const invite = await openInvitation(db, invitationId, principal.userId, principal.email);
    // Expired, revoked, already used, or someone else's: all the same answer.
    if (!invite) throw problem.notFound("invitation");

    // Any other row this person holds there — active, or left over from an
    // earlier removal — is the one to keep: (workspace_id, user_id) is unique.
    const other = await db.maybe<{ id: string; active: boolean }>(
      `select id, (revoked_at is null) as active from app.memberships
        where workspace_id = $1 and user_id = $2 and id <> $3
        order by revoked_at nulls first limit 1`,
      [invite.workspace_id, principal.userId, invite.id],
    );
    if (other) {
      await db.query(
        `update app.memberships
            set accepted_at = coalesce(case when revoked_at is null then accepted_at end, now()),
                revoked_at = null,
                role = case when revoked_at is null then role else $2::app.member_role end
          where id = $1`,
        [other.id, invite.role],
      );
      await db.query("update app.memberships set revoked_at = now() where id = $1", [invite.id]);
    } else {
      await db.query("update app.memberships set user_id = $2, accepted_at = now() where id = $1", [
        invite.id,
        principal.userId,
      ]);
    }

    // Accepting is choosing to work there now.
    await db.query(
      `insert into app.user_preferences (user_id, active_workspace_id) values ($1, $2)
       on conflict (user_id) do update
         set active_workspace_id = excluded.active_workspace_id, updated_at = now()`,
      [principal.userId, invite.workspace_id],
    );
    return invite.workspace_id;
  });

  await audit({
    actorUserId: principal.userId,
    workspaceId,
    action: "member.joined",
    targetType: "membership",
    targetId: invitationId,
  });
  return { workspace_id: workspaceId };
}

export const POST_acceptInvitation = route(async ({ principal, params }) => {
  return acceptWorkspaceInvitation(principal, params.id);
});

/** POST /workspace/invitations/:id/decline */
export const POST_declineInvitation = route(async ({ principal, params }) => {
  // Tenant predicate: an open invitation addressed to the caller (openInvitation).
  const workspaceId = await withServiceTx(async (db) => {
    const invite = await openInvitation(db, params.id, principal.userId, principal.email);
    if (!invite) throw problem.notFound("invitation");
    await db.query("update app.memberships set revoked_at = now() where id = $1", [invite.id]);
    return invite.workspace_id;
  });
  await audit({
    actorUserId: principal.userId,
    workspaceId,
    action: "member.declined",
    targetType: "membership",
    targetId: params.id,
  });
  return { ok: true };
});

/**
 * POST /workspace/members/:id/resend — sends a pending invitation again and
 * restarts its seven days. Reviving an expired one takes a seat again, so the
 * seat limit is checked (FR-TEA-008).
 */
export const POST_resendInvitation = route(async ({ principal, params }) => {
  requireAdmin(principal);
  const row = await withUser(principal.userId, async (db) => {
    const invite = await db.maybe<{ id: string; email: string; expired: boolean }>(
      `select id, invited_email as email, invited_at <= now() - interval '${INVITE_TTL}' as expired
         from app.memberships
        where id = $1 and workspace_id = $2 and accepted_at is null and revoked_at is null
          and invited_email is not null`,
      [params.id, principal.workspaceId],
    );
    if (!invite) throw problem.notFound("invitation");
    const ws = await db.one<{ name: string; seat_limit: number; used: number; inviter: string }>(
      `select w.name, w.seat_limit, ${seatsUsedSql("w.id")} as used,
              (select display_name from app.users where id = $2) as inviter
         from app.workspaces w where w.id = $1`,
      [principal.workspaceId, principal.userId],
    );
    if (invite.expired && ws.used >= ws.seat_limit) {
      throw problem.conflict(`This workspace has ${ws.seat_limit} seats and all are in use.`, {
        seats_used: ws.used,
        seat_limit: ws.seat_limit,
        code: "seat_limit_reached",
      });
    }
    await db.query("update app.memberships set invited_at = now(), invited_by = $2 where id = $1", [
      invite.id,
      principal.userId,
    ]);
    return { ...invite, workspaceName: ws.name, inviter: ws.inviter };
  });

  await enqueueNow(QUEUES.deliverEmail, {
    kind: "workspace_invite",
    membership_id: row.id,
    workspace_id: principal.workspaceId,
    workspace_name: row.workspaceName,
    inviter_name: row.inviter,
    email: row.email,
    sent_at: new Date().toISOString(),
  });
  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "member.invited",
    targetType: "membership",
    targetId: row.id,
    metadata: { resend: true },
  });
  return { ok: true, expires_in_days: INVITE_TTL_DAYS };
});

/** GET /workspaces — every workspace I can act in, and which one I am in. */
export const GET_workspaces = route(async ({ principal }) => {
  // Tenant predicate: the caller's own accepted memberships.
  const rows = await withService((db) =>
    db.query(
      `select w.id, w.name, w.plan_code, m.role,
              (w.owner_user_id = $1) as is_owner,
              (w.id = $2) as active
         from app.memberships m
         join app.workspaces w on w.id = m.workspace_id and w.deleted_at is null
        where m.user_id = $1 and m.accepted_at is not null and m.revoked_at is null
        order by (w.owner_user_id = $1) desc nulls last, w.name`,
      [principal.userId, principal.workspaceId],
    ),
  );
  return { data: rows.rows };
});

/** POST /workspaces/:id/activate — act in another workspace I belong to. */
export const POST_activateWorkspace = route(async ({ principal, params }) => {
  // Tenant predicate: the caller's active membership in the target workspace.
  await withServiceTx(async (db) => {
    const member = await db.maybe<{ id: string }>(
      `select m.id from app.memberships m
         join app.workspaces w on w.id = m.workspace_id and w.deleted_at is null
        where m.workspace_id = $1 and m.user_id = $2
          and m.accepted_at is not null and m.revoked_at is null`,
      [params.id, principal.userId],
    );
    if (!member) throw problem.notFound("workspace");
    await db.query(
      `insert into app.user_preferences (user_id, active_workspace_id) values ($1, $2)
       on conflict (user_id) do update
         set active_workspace_id = excluded.active_workspace_id, updated_at = now()`,
      [principal.userId, params.id],
    );
  });
  await audit({
    actorUserId: principal.userId,
    workspaceId: params.id,
    action: "settings.changed",
    metadata: { surface: "workspace_switch", from: principal.workspaceId },
  });
  return { workspace_id: params.id };
});

/**
 * POST /workspaces/:id/leave {sessions: transfer|delete} — leave a workspace
 * someone else owns, including one joined by domain auto-join (FR-TEA-004's
 * disclosure is only honest if leaving is possible). The meetings created
 * there need the same explicit decision as a removal (FR-TEA-007).
 */
export const POST_leaveWorkspace = route(async ({ principal, params, request }) => {
  const body = await readJson(request).catch(() => ({}) as Record<string, unknown>);
  const disposition = field.enum(body, "sessions", ["transfer", "delete"] as const);

  // Tenant predicate: the caller's own membership in the target workspace, and
  // sessions they own there.
  const affected = await withServiceTx(async (db) => {
    const ws = await db.maybe<{ owner: string | null; is_admin: boolean }>(
      `select w.owner_user_id as owner, m.role = 'admin' as is_admin
         from app.memberships m join app.workspaces w on w.id = m.workspace_id and w.deleted_at is null
        where m.workspace_id = $1 and m.user_id = $2 and m.accepted_at is not null and m.revoked_at is null`,
      [params.id, principal.userId],
    );
    if (!ws) throw problem.notFound("workspace");
    if (ws.owner === principal.userId) {
      throw problem.conflict("The owner cannot leave their own workspace.", { code: "owner_cannot_leave" });
    }
    if (ws.is_admin) {
      const admins = await db.one<{ count: number }>(
        `select count(*)::int as count from app.memberships
          where workspace_id = $1 and role = 'admin' and accepted_at is not null and revoked_at is null
            and user_id <> $2`,
        [params.id, principal.userId],
      );
      if (admins.count === 0 && !ws.owner) {
        throw problem.conflict("A workspace must keep at least one admin.", { code: "last_admin" });
      }
    }
    await db.query(
      "update app.memberships set revoked_at = now() where workspace_id = $1 and user_id = $2 and revoked_at is null",
      [params.id, principal.userId],
    );
    await db.query(
      "update app.user_preferences set active_workspace_id = null where user_id = $1 and active_workspace_id = $2",
      [principal.userId, params.id],
    );
    const res =
      disposition === "transfer"
        ? await db.query<{ id: string }>(
            `update app.sessions s
                set owner_user_id = coalesce(w.owner_user_id,
                      (select m.user_id from app.memberships m
                        where m.workspace_id = s.workspace_id and m.role = 'admin'
                          and m.accepted_at is not null and m.revoked_at is null and m.user_id is not null
                        order by m.accepted_at limit 1),
                      s.owner_user_id)
               from app.workspaces w
              where w.id = s.workspace_id and s.workspace_id = $1 and s.owner_user_id = $2
                and s.deleted_at is null
              returning s.id`,
            [params.id, principal.userId],
          )
        : await db.query<{ id: string }>(
            `update app.sessions
                set deleted_at = now(), status = 'deleted', status_changed_at = now(),
                    purge_after = now() + make_interval(hours => 24)
              where workspace_id = $1 and owner_user_id = $2 and deleted_at is null
              returning id`,
            [params.id, principal.userId],
          );
    return res.rows.map((r) => r.id);
  });

  if (disposition === "delete") {
    for (const id of affected) {
      await enqueueNow(QUEUES.purge, { session_id: id, workspace_id: params.id }, { delaySeconds: 24 * 3600 });
    }
  }
  await audit({
    actorUserId: principal.userId,
    workspaceId: params.id,
    action: "member.revoked",
    metadata: { self: true, sessions: disposition, affected: affected.length },
  });
  return { ok: true, sessions: disposition, affected: affected.length };
});

/**
 * GET /public/autojoin?email= — FR-TEA-004's disclosure at sign-up: whether
 * registering with this address would add the person to a workspace, and
 * which. Only the workspace name is revealed, only for a company domain an
 * admin has opted in, and the lookup is rate-limited.
 */
export const GET_publicAutojoin = publicRoute(
  async ({ url }) => {
    const domain = emailDomain(url.searchParams.get("email") ?? "");
    if (!domain || PUBLIC_EMAIL_DOMAINS.has(domain)) return { autojoin: false };
    const row = await withService((db) =>
      // tenancy: exempt — public disclosure lookup by domain; returns one workspace name, nothing else.
      db.maybe<{ name: string }>(
        `select w.name from app.workspaces w join app.plans p on p.code = w.plan_code
          where lower(w.domain_autojoin) = $1 and w.deleted_at is null
            and coalesce((p.features->>'workspace')::boolean, false)`,
        [domain],
      ),
    );
    return row ? { autojoin: true, workspace_name: row.name, domain } : { autojoin: false };
  },
  { rateLimit: { limit: 30, windowSeconds: 300 } },
);
