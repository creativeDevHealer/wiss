import "server-only";
import { withUser, type Db } from "./db";
import { enqueue, QUEUES } from "./jobs";

/**
 * Account deletion, shared by the two ways an account ends. FR-AUTH-008,
 * NFR-042, §21.2
 *
 *   - DELETE /account (api/account.ts): the person asks, proves it, chooses
 *     what happens to their meetings in shared workspaces, and gets the
 *     30-day grace before maintenance.account_lifecycle destroys everything.
 *   - A Supabase login deleted outside the application (the dashboard): the
 *     account is treated as deleted — a fresh start — the next time that
 *     address signs up (auth.ts appUserIdFor), with no grace. The new sign-up
 *     gets a new account and its own onboarding, never the old one's data.
 *
 * Both run the same steps, so neither can leave behind what the other removes.
 */

export interface DeletionPlan {
  personal: string[];
  sharedSessions: { workspace_id: string; name: string; sessions: number }[];
  ownedTeams: { id: string; name: string; members: number; successor: string | null; successor_name: string | null }[];
}

/**
 * What deleting `userId` would do: the personal workspaces (no other member),
 * the team workspaces it owns and who would take each over, and its meetings in
 * other people's workspaces. On the caller's connection when one is given —
 * inside a service transaction every statement is still keyed by `userId`.
 */
export async function deletionPlan(userId: string, db?: Db): Promise<DeletionPlan> {
  const run = async (conn: Db): Promise<DeletionPlan> => {
    const owned = await conn.query<{
      id: string;
      name: string;
      members: number;
      successor: string | null;
      successor_name: string | null;
    }>(
      `select w.id, w.name,
              (select count(*)::int from app.memberships m
                where m.workspace_id = w.id and m.revoked_at is null and m.accepted_at is not null
                  and m.user_id is distinct from $1) as members,
              s.user_id as successor, su.display_name as successor_name
         from app.workspaces w
         left join lateral (
           select m.user_id from app.memberships m
            where m.workspace_id = w.id and m.role = 'admin' and m.accepted_at is not null
              and m.revoked_at is null and m.user_id is not null and m.user_id <> $1
            order by m.accepted_at limit 1) s on true
         left join app.users su on su.id = s.user_id
        where w.owner_user_id = $1 and w.deleted_at is null`,
      [userId],
    );
    const shared = await conn.query<{ workspace_id: string; name: string; sessions: number }>(
      `select w.id as workspace_id, w.name, count(s.id)::int as sessions
         from app.memberships m
         join app.workspaces w on w.id = m.workspace_id and w.deleted_at is null
         join app.sessions s on s.workspace_id = w.id and s.owner_user_id = $1 and s.deleted_at is null
        where m.user_id = $1 and m.accepted_at is not null and m.revoked_at is null
          and (w.owner_user_id is distinct from $1
               or exists (select 1 from app.memberships o
                           where o.workspace_id = w.id and o.revoked_at is null
                             and o.accepted_at is not null and o.user_id is distinct from $1))
        group by w.id, w.name`,
      [userId],
    );
    return {
      personal: owned.rows.filter((w) => w.members === 0).map((w) => w.id),
      sharedSessions: shared.rows,
      ownedTeams: owned.rows.filter((w) => w.members > 0),
    };
  };
  return db ? run(db) : withUser(userId, run);
}

/**
 * Disables an account now and schedules its destruction. Runs inside the
 * caller's service transaction; every statement is keyed by `userId` or by the
 * workspaces the plan found it owns. Returns how many meetings in shared
 * workspaces were deleted.
 *
 *   - team workspaces it owns pass to their longest-standing admin;
 *   - its meetings in shared workspaces are handed over or deleted;
 *   - its personal workspace and meetings are hidden now, destroyed at the purge;
 *   - memberships, integrations, calendar auto-join and consents end now.
 */
export async function scheduleAccountDeletion(
  db: Db,
  userId: string,
  plan: DeletionPlan,
  options: { sharedSessions: "transfer" | "delete"; purgeAfter: Date; purgeDelaySeconds: number },
): Promise<number> {
  for (const w of plan.ownedTeams) {
    if (!w.successor) continue;
    await db.query("update app.workspaces set owner_user_id = $2 where id = $1 and owner_user_id = $3", [
      w.id,
      w.successor,
      userId,
    ]);
  }

  // Meetings in shared workspaces: the person's own choice (FR-TEA-007).
  if (options.sharedSessions === "transfer") {
    await db.query(
      `update app.sessions s
          set owner_user_id = coalesce(
                case when w.owner_user_id <> $1 then w.owner_user_id end,
                (select m.user_id from app.memberships m
                  where m.workspace_id = s.workspace_id and m.role = 'admin'
                    and m.accepted_at is not null and m.revoked_at is null
                    and m.user_id is not null and m.user_id <> $1
                  order by m.accepted_at limit 1),
                s.owner_user_id)
         from app.workspaces w
        where w.id = s.workspace_id and s.owner_user_id = $1 and s.deleted_at is null
          and s.workspace_id <> all($2::char(26)[])`,
      [userId, plan.personal],
    );
  }
  const removed = (
    await db.query<{ id: string; workspace_id: string }>(
      `update app.sessions
          set deleted_at = now(), status = 'deleted', status_changed_at = now(),
              purge_after = now() + make_interval(hours => 24)
        where owner_user_id = $1 and deleted_at is null
          and workspace_id <> all($2::char(26)[])
        returning id, workspace_id`,
      [userId, plan.personal],
    )
  ).rows;

  // The personal workspace: hidden now, destroyed at the purge.
  if (plan.personal.length) {
    await db.query(
      `update app.sessions
          set deleted_at = now(), status = 'deleted', status_changed_at = now(),
              purge_after = $2
        where workspace_id = any($1::char(26)[]) and deleted_at is null`,
      [plan.personal, options.purgeAfter],
    );
    await db.query(
      "update app.workspaces set deleted_at = now(), domain_autojoin = null where id = any($1::char(26)[])",
      [plan.personal],
    );
    await db.query(
      "update app.billing_profiles set auto_recharge_enabled = false where workspace_id = any($1::char(26)[])",
      [plan.personal],
    );
    // Only this new deletion requests cancellation. Do not sweep historical
    // deleted accounts: their subscriptions require a separate owner decision.
    for (const workspaceId of plan.personal) {
      await enqueue(db, QUEUES.billingDeletedWorkspace, { workspace_id: workspaceId }, {
        key: `account_billing_end|${workspaceId}|${options.purgeAfter.toISOString()}`,
      });
    }
  }

  // Nothing keeps acting on the person's behalf once this has run.
  await db.query("update app.memberships set revoked_at = now() where user_id = $1 and revoked_at is null", [userId]);
  await db.query(
    `update app.integrations
        set status = 'revoked', access_token_enc = null, refresh_token_enc = null
      where user_id = $1`,
    [userId],
  );
  await db.query("update app.calendar_events set join_intent = false where user_id = $1", [userId]);
  await db.query("update app.consents set revoked_at = now() where user_id = $1 and revoked_at is null", [userId]);
  await db.query("update app.users set deleted_at = now(), purge_after = $2 where id = $1", [
    userId,
    options.purgeAfter,
  ]);

  // The purge; the hourly sweep is the backstop if this job is lost.
  await enqueue(
    db,
    QUEUES.accountLifecycle,
    { user_id: userId },
    { key: `account_purge|${userId}`, delaySeconds: options.purgeDelaySeconds },
  );
  for (const s of removed) {
    await enqueue(db, QUEUES.purge, { session_id: s.id, workspace_id: s.workspace_id }, { delaySeconds: 24 * 3600 });
  }
  return removed.length;
}

/**
 * Fresh start for an address whose Supabase login was deleted outside the
 * application. The old account is deleted with no grace — the login that could
 * have cancelled it no longer exists — and its address is released, so the
 * caller can provision a new account for the same address in the same
 * transaction. A team workspace with no admin to take it over stays with its
 * members; the purge nulls its owner (0033).
 */
export async function retireOrphanedAccount(db: Db, userId: string): Promise<void> {
  const plan = await deletionPlan(userId, db);
  await scheduleAccountDeletion(db, userId, plan, {
    sharedSessions: "delete",
    purgeAfter: new Date(),
    purgeDelaySeconds: 0,
  });
  // `.invalid` is reserved (RFC 2606): the retired row can never collide with,
  // or receive mail for, a real address.
  await db.query(
    `update app.users
        set email = 'retired+' || id || '@deleted.invalid', auth_user_id = null
      where id = $1`,
    [userId],
  );
}
