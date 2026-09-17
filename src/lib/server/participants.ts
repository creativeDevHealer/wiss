import "server-only";
import type { Db } from "./db";
import { searchKey } from "./hebrew";

/**
 * Who was in the meeting. §9.3, FR-ASR-012, contract C15
 *
 * Three sources, merged into app.participants:
 *
 *   speakers   the labels the transcript uses — real names where the bot
 *              provider attributed speech, anonymous "S1…" where only the
 *              recogniser separated voices;
 *   provider   the bot's participant list (names, sometimes emails);
 *   calendar   the invitation's attendees: emails and the organiser flag
 *              only. Names are never read from a calendar — every name here
 *              is the meeting's own (0044).
 *
 * Emails are matched to workspace members so a participant carries `user_id`,
 * which is what "my action items" resolves through. Renames a user made are
 * never overwritten: only empty fields are filled.
 */

export interface RosterEntry {
  name: string | null;
  email: string | null;
  organizer: boolean;
}

/** An invitee as the calendar sync stores it: no name (see the header). */
export interface CalendarAttendee {
  email?: string | null;
  organizer?: boolean;
  self?: boolean;
  response?: string | null;
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function cleanEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return EMAIL.test(email) ? email : null;
}

function cleanName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.replace(/\s+/g, " ").trim();
  return name.length > 0 && name.length <= 200 ? name : null;
}

export function nameKey(name: string): string {
  return searchKey(name);
}

/** Anonymous labels the recogniser produced ("S1"), as opposed to a person's name. */
export function isAnonymousLabel(label: string): boolean {
  return /^S\d+$/.test(label) || /^\?\d+$/.test(label);
}

/** Display name for an anonymous recogniser label: "דובר 2". */
export function anonymousDisplayName(label: string): string {
  const n = label.replace(/^\D+/, "");
  return `דובר ${n || label}`;
}

/**
 * Provider participants and calendar attendees as one list, one entry per
 * person: matched by email first, then by name. The calendar contributes
 * emails and the organiser flag; every name is the provider's (it is what the
 * meeting showed).
 */
export function mergeRoster(
  provider: { name: string | null; email: string | null }[],
  calendar: CalendarAttendee[],
): RosterEntry[] {
  const out: RosterEntry[] = [];
  const find = (email: string | null, name: string | null) =>
    out.find(
      (r) =>
        (email && r.email === email) ||
        (name && r.name && nameKey(r.name) === nameKey(name)),
    );
  for (const a of calendar) {
    const email = cleanEmail(a.email);
    if (!email) continue;
    const existing = find(email, null);
    if (existing) {
      existing.organizer ||= !!a.organizer;
    } else {
      out.push({ name: null, email, organizer: !!a.organizer });
    }
  }
  for (const p of provider) {
    const email = cleanEmail(p.email);
    const name = cleanName(p.name);
    if (!email && !name) continue;
    const existing = find(email, name);
    if (existing) {
      existing.email ??= email;
      if (name) existing.name = name;
    } else {
      out.push({ name, email, organizer: false });
    }
  }
  return out;
}

/** The attendees stored on the session's calendar event, if it came from one. */
export async function calendarAttendees(
  db: Db,
  session: { calendar_event_id: string | null; workspace_id: string },
): Promise<{ attendees: CalendarAttendee[]; organizerEmail: string | null }> {
  if (!session.calendar_event_id) return { attendees: [], organizerEmail: null };
  const row = await db.maybe<{ attendees: CalendarAttendee[] | null; organizer_email: string | null }>(
    `select attendees, organizer_email::text as organizer_email from app.calendar_events
      where id = $1 and workspace_id = $2`,
    [session.calendar_event_id, session.workspace_id],
  );
  const attendees = Array.isArray(row?.attendees) ? row!.attendees : [];
  const organizerEmail = cleanEmail(row?.organizer_email);
  return {
    // Field by field, not spread: a row synced before 0044 may still carry a
    // name, and it is not read.
    attendees: attendees.map((a) => ({
      email: a.email ?? null,
      organizer: !!a.organizer || (!!organizerEmail && cleanEmail(a.email) === organizerEmail),
      self: !!a.self,
      response: a.response ?? null,
    })),
    organizerEmail,
  };
}

/**
 * Writes speakers and roster into app.participants and returns the participant
 * id for each speaker label. Idempotent: a re-transcription upserts the same
 * rows. The caller's transaction carries the tenant (workspace_id on every
 * statement below).
 */
/**
 * Workspace members by the name they go by.
 *
 * A meeting platform names the people in the call but rarely gives their email
 * — Google Meet gives none at all — so email matching alone leaves the account
 * owner's own speech attributed to a stranger. The name a member chose is then
 * the only evidence there is, and it is good evidence: it is the name they set
 * on their account and the one they join meetings under. Two members sharing a
 * name is no evidence at all, so such a name links to neither.
 */
async function membersByName(db: Db, workspaceId: string): Promise<Map<string, string>> {
  const res = await db.query<{ id: string; display_name: string | null }>(
    `select u.id, u.display_name
       from app.users u
       join app.memberships m on m.user_id = u.id
      where m.workspace_id = $1 and m.accepted_at is not null and m.revoked_at is null
        and u.deleted_at is null`,
    [workspaceId],
  );
  const byName = new Map<string, string>();
  const shared = new Set<string>();
  for (const row of res.rows) {
    const key = row.display_name ? nameKey(row.display_name) : "";
    if (!key) continue;
    if (byName.has(key)) shared.add(key);
    byName.set(key, row.id);
  }
  for (const key of shared) byName.delete(key);
  return byName;
}

export async function writeParticipants(
  db: Db,
  session: { id: string; workspace_id: string },
  speakers: string[],
  roster: RosterEntry[],
): Promise<Map<string, string>> {
  const emails = [...new Set(roster.map((r) => r.email).filter((e): e is string => !!e))];
  const members = new Map<string, string>();
  if (emails.length) {
    const res = await db.query<{ id: string; email: string }>(
      `select u.id, lower(u.email::text) as email
         from app.users u
         join app.memberships m on m.user_id = u.id
        where m.workspace_id = $1 and m.accepted_at is not null and m.revoked_at is null
          and u.deleted_at is null and lower(u.email::text) = any($2::text[])`,
      [session.workspace_id, emails],
    );
    for (const r of res.rows) members.set(r.email, r.id);
  }

  const byName = new Map<string, RosterEntry>();
  for (const r of roster) if (r.name) byName.set(nameKey(r.name), r);
  const claimed = new Set<RosterEntry>();
  const memberNames = await membersByName(db, session.workspace_id);
  /** The member this person is, by email where there is one, otherwise by name. */
  const memberFor = (email: string | null | undefined, name: string | null | undefined) =>
    (email ? members.get(email) : null) ?? (name ? (memberNames.get(nameKey(name)) ?? null) : null) ?? null;

  const ids = new Map<string, string>();
  for (const label of speakers) {
    const anonymous = isAnonymousLabel(label);
    const person = anonymous ? undefined : byName.get(nameKey(label));
    if (person) claimed.add(person);
    const row = await db.one<{ id: string }>(
      `insert into app.participants
         (session_id, workspace_id, display_name, speaker_label, email, is_organiser, user_id)
       values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (session_id, speaker_label) do update
         set email        = coalesce(app.participants.email, excluded.email),
             is_organiser = app.participants.is_organiser or excluded.is_organiser,
             user_id      = coalesce(app.participants.user_id, excluded.user_id)
       returning id`,
      [
        session.id,
        session.workspace_id,
        anonymous ? anonymousDisplayName(label) : label,
        label,
        person?.email ?? null,
        person?.organizer ?? false,
        // The speaker's own label is a name where the provider attributed the
        // speech ("Aiden Lee"), so it identifies a member even with no email.
        memberFor(person?.email, anonymous ? null : (person?.name ?? label)),
      ],
    );
    ids.set(label, row.id);
  }

  // Everyone else on the roster: present, possibly silent, and the organiser
  // the recipient rules may need (§13.1).
  for (const person of roster) {
    if (claimed.has(person)) continue;
    const userId = memberFor(person.email, person.name);
    const display = person.name ?? person.email!.split("@")[0];
    const existing = await db.maybe<{ id: string }>(
      `select id from app.participants
        where session_id = $1 and workspace_id = $2
          and ((email is not null and lower(email::text) = $3) or lower(display_name) = lower($4))
        limit 1`,
      [session.id, session.workspace_id, person.email ?? "", display],
    );
    if (existing) {
      await db.query(
        `update app.participants
            set email = coalesce(email, $3), is_organiser = is_organiser or $4,
                user_id = coalesce(user_id, $5)
          where id = $1 and workspace_id = $2`,
        [existing.id, session.workspace_id, person.email, person.organizer, userId],
      );
    } else {
      await db.query(
        `insert into app.participants
           (session_id, workspace_id, display_name, speaker_label, email, is_organiser, user_id)
         values ($1,$2,$3,null,$4,$5,$6)`,
        [session.id, session.workspace_id, display, person.email, person.organizer, userId],
      );
    }
  }
  return ids;
}
