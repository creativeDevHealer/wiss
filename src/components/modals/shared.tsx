"use client";

import type { ReactNode } from "react";
import { Button } from "@/components/ui/Button";
import { useT } from "@/lib/i18n/client";

export const WA_NUMBER = "055-989-9532";
export type Cycle = "annual" | "monthly";

/** The reference dialogs' footer: a wide blue primary and a small outlined "ביטול" on the end side. */
export function Footer({
  primary,
  onPrimary,
  onCancel,
  disabled,
}: {
  primary: string;
  onPrimary: () => void;
  onCancel: () => void;
  disabled?: boolean;
}) {
  const t = useT();
  return (
    <>
      <Button size="lg" className="flex-1" onClick={onPrimary} disabled={disabled}>
        {primary}
      </Button>
      <Button size="lg" variant="secondary" onClick={onCancel}>
        {t("common.cancel")}
      </Button>
    </>
  );
}

/**
 * FR-INT-003 / §10: say both what is read and what is never touched, at
 * consent time. Two small lines under the dialog's sentence — the reference
 * dialogs (16, 17) carry no box here, so this stays secondary to them.
 * `icon` is accepted for existing callers and no longer drawn.
 */
export function ScopeNote({ reads, never }: { icon?: ReactNode; reads: string; never: string }) {
  const t = useT();
  return (
    <ul className="mt-3 space-y-0.5 text-[0.75rem] leading-5 text-[var(--muted)]">
      <li>
        <span className="font-semibold text-[var(--ink-2)]">{t("cap.connect.reads")}</span> {reads}
      </li>
      <li>
        <span className="font-semibold text-[var(--ink-2)]">{t("cap.connect.never")}</span> {never}
      </li>
    </ul>
  );
}
