/** Plain-text topic labels, shared by the meeting page and email. Never HTML/Markdown. */
export function summaryTextLines(text: string): { label: string | null; body: string }[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const match = /^([^:\n]{2,64}):(?:\s+|$)(.*)$/.exec(line);
    if (!match || !/\p{L}/u.test(match[1]) || /[<>]/.test(match[1])) {
      return { label: null, body: line };
    }
    return { label: match[1], body: match[2] };
  });
}

/** A plain-text format that remains readable in exports and older clients. */
export function summaryTopic(text: string): { category: string; title: string; bullets: string[] } | null {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const heading = /^([^\n]{2,80}) \/ ([^\n]{2,100}):$/.exec(lines[0] ?? "");
  if (!heading || lines.length < 2 || lines.slice(1).some(line => !line.startsWith("• "))) return null;
  return { category: heading[1], title: heading[2], bullets: lines.slice(1).map(line => line.slice(2).trim()) };
}

/** Group only the new format; legacy and manually edited prose is never dropped. */
export function summaryTopicGroups<T extends { text: string }>(blocks: readonly T[]) {
  const groups = new Map<string, { block: T; topic: NonNullable<ReturnType<typeof summaryTopic>> }[]>();
  const legacy: T[] = [];
  for (const block of blocks) {
    const topic = summaryTopic(block.text);
    if (!topic) { legacy.push(block); continue; }
    const items = groups.get(topic.category) ?? [];
    items.push({ block, topic });
    groups.set(topic.category, items);
  }
  return { groups: [...groups.entries()], legacy };
}

export function summaryTimestamp(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60).toString().padStart(2, "0")}:${(seconds % 60).toString().padStart(2, "0")}`;
}
