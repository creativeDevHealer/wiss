import type { ReactNode } from "react";

/**
 * A meeting-page panel with nothing in it yet: a grey icon over one muted
 * line, centred, as the existing app shows "no transcript" and "no summary".
 * An optional action sits under the line.
 */
export function PanelEmpty({
  icon,
  text,
  children,
  className = "",
}: {
  icon: ReactNode;
  text: string;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div className={`flex flex-col items-center justify-center gap-3 px-6 py-16 text-center ${className}`}>
      <span aria-hidden className="text-[var(--faint)] opacity-70">
        {icon}
      </span>
      <p className="text-[0.875rem] text-[var(--muted)]">{text}</p>
      {children}
    </div>
  );
}
