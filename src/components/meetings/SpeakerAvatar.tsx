/** The same speaker colour is used in the transcript and talk-time chart. */
export function SpeakerAvatar({ name, color }: { name: string; color: string }) {
  const initial = Array.from(name.trim())[0]?.toLocaleUpperCase() || "?";
  return <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-md text-[0.75rem] font-bold"
    style={{ color: `color-mix(in srgb, ${color} 75%, var(--ink))`, background: `color-mix(in srgb, ${color} 14%, var(--surface))` }}>{initial}</span>;
}
