/** The same speaker colour is used in the transcript and talk-time chart. */
export function SpeakerAvatar({ name, color, size = "md" }: { name: string; color: string; size?: "sm" | "md" }) {
  const initial = Array.from(name.trim())[0]?.toLocaleUpperCase() || "?";
  return <span aria-hidden className={`grid shrink-0 place-items-center rounded-full font-bold ${size === "sm" ? "size-6 text-[0.6875rem]" : "size-8 text-[0.8125rem]"}`}
    style={{ color: `color-mix(in srgb, ${color} 80%, var(--ink))`, background: `color-mix(in srgb, ${color} 16%, var(--surface))` }}>{initial}</span>;
}

/** A share of the talk as a small ring in the speaker's colour, the percentage inside. */
export function ShareRing({ share, color, label }: { share: number; color: string; label: string }) {
  const r = 15;
  const length = 2 * Math.PI * r;
  const filled = Math.max(0, Math.min(1, share)) * length;
  return (
    <span className="relative grid size-10 shrink-0 place-items-center">
      <svg viewBox="0 0 36 36" aria-hidden className="absolute inset-0 size-full -rotate-90">
        <circle cx="18" cy="18" r={r} fill="none" stroke="var(--sunken)" strokeWidth="3.5" />
        {filled > 0 ? <circle cx="18" cy="18" r={r} fill="none" stroke={color} strokeWidth="3.5" strokeLinecap="round"
          strokeDasharray={`${filled} ${length}`} /> : null}
      </svg>
      <span className="text-[0.625rem] font-bold tabular-nums text-[var(--ink-2)]"><bdi dir="ltr">{label}</bdi></span>
    </span>
  );
}
