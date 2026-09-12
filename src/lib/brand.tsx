import Image from "next/image";

/**
 * Brand identity — the ONE place the product name and lockup are defined.
 * Change `name` here and it changes everywhere, including the name the bot
 * shows in other people's meeting participant lists.
 */

export const brand = {
  name: "Wiss AI",
  /** Shown to every participant of every meeting the bot joins. */
  botDisplayName: "Wiss AI Notetaker",
  domain: "wiss.co.il",
} as const;

/**
 * The two source lockups were supplied at different scales (the dark wordmark
 * was ~6% larger relative to the mark). They are normalised in
 * `public/brand/` onto one 542×215 canvas with the hexagon aligned, so
 * switching theme swaps the artwork without shifting the layout.
 */
const LOCKUP_ASPECT = 542 / 215;

export function BrandLockup({
  /** Height of the lockup in px. Width follows the aspect ratio. */
  size = 36,
  /**
   * "auto" follows the theme. "light" pins the dark-navy wordmark — use it on
   * the cloud photograph, which stays light in both themes, and on any white
   * card that does not repaint in dark mode.
   */
  variant = "auto",
  className,
  priority,
}: {
  size?: number;
  variant?: "auto" | "light";
  className?: string;
  priority?: boolean;
}) {
  const width = Math.round(size * LOCKUP_ASPECT);

  return (
    <span
      className={`relative inline-block shrink-0 ${className ?? ""}`}
      style={{ width, height: size }}
      role="img"
      aria-label={brand.name}
    >
      <Image
        src="/brand/logo-light.webp"
        alt=""
        width={542}
        height={215}
        priority={priority}
        className={`absolute inset-0 h-full w-full object-contain object-center ${
          variant === "auto" ? "brand-logo-light" : ""
        }`}
      />
      {variant === "auto" ? (
        <Image
          src="/brand/logo-dark.webp"
          alt=""
          width={542}
          height={215}
          priority={priority}
          className="brand-logo-dark absolute inset-0 h-full w-full object-contain object-center"
        />
      ) : null}
    </span>
  );
}

/** The hexagon alone, for square slots (tight headers, the bot chip, avatars). */
export function BrandMark({
  size = 36,
  className,
  priority,
}: {
  size?: number;
  className?: string;
  priority?: boolean;
}) {
  return (
    <Image
      src="/brand/mark.webp"
      alt=""
      aria-hidden
      width={215}
      height={215}
      priority={priority}
      className={`shrink-0 object-contain ${className ?? ""}`}
      style={{ width: size, height: size }}
    />
  );
}
