/**
 * The loading spinner.
 *
 * Drawn here rather than borrowed from the icon set. The previous one spun
 * Iconsax's Refresh2 — a "reload" glyph, which reads as an action you can take
 * rather than a state you are in — and it wobbled, because a pair of arrowheads
 * is not a ring centred in the viewBox. This is an arc on a faint track,
 * geometrically centred, so it turns in place. Colour comes from currentColor.
 *
 * With a `label` it announces itself (role="status"). Without one it is
 * decorative, for places where adjacent text already says what is happening —
 * the "מתמלל…" status pill, for instance.
 *
 * Prefer a skeleton wherever the shape of the coming content is known. The
 * spinner is for work with no shape: a redirect, a pipeline stage running.
 */
export function Spinner({
  size = 20,
  label,
  className = "",
}: {
  size?: number;
  label?: string;
  className?: string;
}) {
  // A 2.6/24 stroke drops below a device pixel at small sizes; thicken there.
  const stroke = size <= 14 ? 3.2 : 2.6;

  const svg = (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      aria-hidden
      className={`spinner shrink-0 ${label ? "" : className}`}
    >
      <circle cx="12" cy="12" r="9.5" stroke="currentColor" strokeWidth={stroke} opacity={0.2} />
      <path
        d="M21.5 12A9.5 9.5 0 0 0 12 2.5"
        stroke="currentColor"
        strokeWidth={stroke}
        strokeLinecap="round"
      />
    </svg>
  );

  if (!label) return svg;
  return (
    <span role="status" className={`inline-flex ${className}`}>
      {svg}
      <span className="sr-only">{label}</span>
    </span>
  );
}
