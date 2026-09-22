import type { WsParticipant } from "./detail";

export interface SummaryMention {
  text: string;
  self: boolean;
}

/** Viewer-only annotations; never rewrite the shared summary or infer identity from a name. */
export function summaryMentions(
  text: string,
  participants: readonly WsParticipant[],
  viewerUserId: string | null,
): SummaryMention[] {
  if (!viewerUserId) return [{ text, self: false }];
  const names = new Map<string, { name: string; users: Set<string | null> }>();
  for (const participant of participants) {
    for (const raw of [participant.displayName, participant.speakerLabel]) {
      const name = raw?.trim();
      if (!name || /^S\d+$|^\?\d+$/.test(name)) continue;
      const key = name.toLowerCase();
      const entry = names.get(key) ?? { name, users: new Set<string | null>() };
      entry.users.add(participant.userId);
      names.set(key, entry);
    }
  }
  if (![...names.values()].some(n => n.users.size === 1 && n.users.has(viewerUserId))) return [{ text, self: false }];
  const escaped = [...names.values()].sort((a, b) => b.name.length - a.name.length)
    .map(n => n.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_-])(?:${escaped.join("|")})(?![\\p{L}\\p{M}\\p{N}_-])`, "giu");
  const parts: SummaryMention[] = [];
  let start = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > start) parts.push({ text: text.slice(start, match.index), self: false });
    const entry = names.get(match[0].toLowerCase());
    parts.push({ text: match[0], self: !!entry && entry.users.size === 1 && entry.users.has(viewerUserId) });
    start = match.index + match[0].length;
  }
  if (start < text.length) parts.push({ text: text.slice(start), self: false });
  return parts;
}
