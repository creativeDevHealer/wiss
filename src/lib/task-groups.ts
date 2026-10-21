/** Group by participant identity, never by display name. Preserve source order. */
export function groupTasksByOwner<T extends { ownerParticipantId: string | null }>(items: readonly T[]) {
  const groups = new Map<string, { key: string; ownerParticipantId: string | null; items: T[] }>();
  for (const item of items) {
    const key = item.ownerParticipantId === null ? "unassigned" : `participant:${item.ownerParticipantId}`;
    let group = groups.get(key);
    if (!group) {
      group = { key, ownerParticipantId: item.ownerParticipantId, items: [] };
      groups.set(key, group);
    }
    group.items.push(item);
  }
  // Unassigned commitments remain visible, after the identified owners.
  return [...groups.values()].sort((a, b) => Number(a.ownerParticipantId === null) - Number(b.ownerParticipantId === null));
}
