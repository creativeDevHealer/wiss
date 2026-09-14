import "server-only";
import type { Db } from "./db";
import { normaliseForStorage, searchKey } from "./hebrew";

/**
 * Custom vocabulary. FR-ASR-005, FR-ASR-006, §9.2
 *
 *   vocab ← workspace custom vocabulary            (plans with `custom_vocab`)
 *         ∪ participant display names
 *         ∪ workspace name and product nouns from the assistant profile
 *
 * Names are where Hebrew recognisers fail most visibly and most damagingly: a
 * misrecognised name propagates into the summary, the action items and the
 * email, and it is the error a user notices first.
 *
 * Harvesting only ever *suggests*: words people corrected in transcripts
 * become candidates the settings screen offers. Calendar invitations are not a
 * source — attendee names are never read from a calendar (0044); older
 * suggestions may still carry source 'calendar'.
 */

export const MAX_TERMS_PER_WORKSPACE = 500;

/** A term as stored and shown: §9.4-normalised, one line, 1–60 characters, with a letter in it. */
export function cleanTerm(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const term = normaliseForStorage(raw).replace(/\s+/g, " ").trim();
  if (term.length < 1 || term.length > 60) return null;
  if (!/\p{L}/u.test(term)) return null;
  return term;
}

export function termKey(term: string): string {
  return searchKey(term);
}

const STOPWORDS = new Set(
  [
    "של", "את", "על", "עם", "זה", "זו", "זאת", "לא", "כן", "אני", "אתה", "את", "הוא", "היא", "אנחנו", "הם", "הן",
    "מה", "מי", "אבל", "או", "גם", "רק", "כל", "יש", "אין", "היה", "הייתה", "היו", "להיות", "כי", "אם", "אז", "עוד",
    "כמו", "עד", "אחרי", "לפני", "שלי", "שלך", "שלו", "שלה", "שלנו", "אותו", "אותה", "פה", "שם", "כאן", "טוב", "בסדר",
    "the", "a", "an", "and", "or", "to", "of", "in", "on", "is", "it", "we", "you", "i", "this", "that", "ok", "okay",
  ].map((w) => searchKey(w)),
);

/**
 * Words a correction introduced: present in the corrected text, absent from
 * what the recogniser wrote. A person fixing a transcript is almost always
 * fixing a name or a term — which is exactly what the vocabulary is for.
 */
export function tokensAdded(original: string, corrected: string): string[] {
  const words = (text: string) =>
    text
      .split(/\s+/)
      .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
      .filter(Boolean);
  const before = new Set(words(original).map((w) => searchKey(w)));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const word of words(corrected)) {
    const key = searchKey(word);
    if (!key || before.has(key) || seen.has(key) || STOPWORDS.has(key)) continue;
    if (key.length < 2 || !/\p{L}/u.test(word) || /^\d+$/.test(key)) continue;
    seen.add(key);
    out.push(word);
  }
  return out;
}

/** Latin-script product nouns and quoted terms in free text (an assistant profile). */
export function productNouns(text: string | null | undefined): string[] {
  if (!text) return [];
  const out = new Set<string>();
  // Capitalised Latin runs ("HubSpot CRM", "Salesforce") — product and company
  // names, not the ordinary English words around them.
  for (const m of text.matchAll(/\b[A-Z][A-Za-z0-9.+#&-]*(?:\s[A-Z][A-Za-z0-9.+#&-]*)*/g)) {
    const word = m[0].replace(/[.-]+$/, "");
    if (word.length >= 2 && !STOPWORDS.has(searchKey(word))) out.add(word);
  }
  for (const m of text.matchAll(/["“”״']([^"“”״']{2,40})["“”״']/g)) out.add(m[1].trim());
  return [...out];
}

/**
 * Records candidate terms for a workspace, counting repeat sightings. Terms
 * already in the vocabulary, or dismissed, are left alone.
 */
export async function suggestTerms(
  db: Db,
  workspaceId: string,
  terms: string[],
  source: "correction",
): Promise<number> {
  let written = 0;
  const seen = new Set<string>();
  for (const raw of terms) {
    const term = cleanTerm(raw);
    if (!term) continue;
    const key = termKey(term);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const res = await db.query(
      `insert into app.vocabulary_suggestions (workspace_id, term, term_key, source)
       select $1, $2, $3, $4
        where not exists (select 1 from app.vocabulary_terms t
                           where t.workspace_id = $1 and t.term_key = $3)
       on conflict (workspace_id, term_key) do update
         set occurrences = app.vocabulary_suggestions.occurrences + 1,
             last_seen_at = now()
         where app.vocabulary_suggestions.dismissed_at is null
           and app.vocabulary_suggestions.accepted_at is null`,
      [workspaceId, term, key, source],
    );
    written += res.rowCount;
  }
  return written;
}

/**
 * The key terms for one session's recognition. Custom terms only where the plan
 * includes `custom_vocab`; names and the workspace's own nouns always — they
 * cost nothing and they are where recognition fails worst. Drafted assistant
 * fields never contribute (C5: drafts never reach a prompt).
 */
export async function vocabularyForSession(
  db: Db,
  session: { id: string; workspace_id: string; owner_user_id: string },
  input: { includeCustom: boolean; names: string[] },
): Promise<string[]> {
  const terms: string[] = [];
  if (input.includeCustom) {
    const custom = await db.query<{ term: string }>(
      `select term from app.vocabulary_terms where workspace_id = $1 order by created_at desc limit 200`,
      [session.workspace_id],
    );
    terms.push(...custom.rows.map((r) => r.term));
  }
  terms.push(...input.names);

  const context = await db.maybe<{ workspace_name: string | null; profile: Record<string, unknown> | null; owner: Record<string, unknown> | null }>(
    `select w.name as workspace_name,
            (select to_jsonb(ap) from app.assistant_profiles ap where ap.user_id = $2) as profile,
            (select to_jsonb(u) - 'email' from app.users u where u.id = $2) as owner
       from app.workspaces w where w.id = $1`,
    [session.workspace_id, session.owner_user_id],
  );
  if (context?.workspace_name) terms.push(context.workspace_name);
  const owner = context?.owner ?? {};
  if (typeof owner.company_name === "string") terms.push(owner.company_name); // C4
  const profile = context?.profile ?? {};
  if (typeof profile.business_context === "string" && profile.context_is_draft !== true) {
    terms.push(...productNouns(profile.business_context));
  }
  if (typeof profile.objective === "string" && profile.objective_is_draft !== true) {
    terms.push(...productNouns(profile.objective));
  }
  if (typeof owner.company_description === "string") terms.push(...productNouns(owner.company_description));
  if (Array.isArray(owner.recurring_topics)) {
    for (const t of owner.recurring_topics) if (typeof t === "string") terms.push(t);
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of terms) {
    const term = cleanTerm(raw);
    if (!term) continue;
    const key = termKey(term);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(term);
    if (out.length >= 100) break;
  }
  return out;
}
