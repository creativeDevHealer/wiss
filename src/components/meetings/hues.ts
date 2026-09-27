/**
 * The meeting workspace's accent hues (globals.css --hue-*), as whole class
 * strings. Tailwind generates only the classes it can read in the source, so a
 * hue is never spliced into a class name: every class is written out here.
 * Accents mark what a thing is (a section, a figure, a tab); they are not data.
 */
export type Hue = "blue" | "violet" | "pink" | "teal" | "amber" | "cyan";

export const HUES: Record<Hue, { ink: string; soft: string; border: string; marker: string }> = {
  blue: {
    ink: "text-[var(--hue-blue)]",
    soft: "bg-[var(--hue-blue-soft)]",
    border: "border-[color-mix(in_srgb,var(--hue-blue)_18%,var(--line))]",
    marker: "marker:text-[var(--hue-blue)]",
  },
  violet: {
    ink: "text-[var(--hue-violet)]",
    soft: "bg-[var(--hue-violet-soft)]",
    border: "border-[color-mix(in_srgb,var(--hue-violet)_18%,var(--line))]",
    marker: "marker:text-[var(--hue-violet)]",
  },
  pink: {
    ink: "text-[var(--hue-pink)]",
    soft: "bg-[var(--hue-pink-soft)]",
    border: "border-[color-mix(in_srgb,var(--hue-pink)_18%,var(--line))]",
    marker: "marker:text-[var(--hue-pink)]",
  },
  teal: {
    ink: "text-[var(--hue-teal)]",
    soft: "bg-[var(--hue-teal-soft)]",
    border: "border-[color-mix(in_srgb,var(--hue-teal)_18%,var(--line))]",
    marker: "marker:text-[var(--hue-teal)]",
  },
  amber: {
    ink: "text-[var(--hue-amber)]",
    soft: "bg-[var(--hue-amber-soft)]",
    border: "border-[color-mix(in_srgb,var(--hue-amber)_18%,var(--line))]",
    marker: "marker:text-[var(--hue-amber)]",
  },
  cyan: {
    ink: "text-[var(--hue-cyan)]",
    soft: "bg-[var(--hue-cyan-soft)]",
    border: "border-[color-mix(in_srgb,var(--hue-cyan)_18%,var(--line))]",
    marker: "marker:text-[var(--hue-cyan)]",
  },
};

/** Template sections cycle through these, after the fixed parts take theirs. */
export const SECTION_HUES: readonly Hue[] = ["violet", "cyan", "amber", "teal", "pink", "blue"];
