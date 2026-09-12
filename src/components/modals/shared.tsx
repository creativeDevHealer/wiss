"use client";

import { Button } from "@/components/ui/Button";
import { useT } from "@/lib/i18n/client";

export const WA_NUMBER = "055-989-9532";
export type Cycle = "annual" | "monthly";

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

/** FR-INT-003 / §10: say both what is read and what is never touched, at consent time. */
export function ScopeNote({
  icon,
  reads,
  never,
}: {
  icon: React.ReactNode;
  reads: string;
  never: string;
}) {
  const t = useT();
  return (
    <div className="mt-4 flex gap-3 rounded-xl bg-[var(--sunken)] p-3.5">
      <span className="mt-0.5 shrink-0">{icon}</span>
      <ul className="space-y-1 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
        <li>
          <strong className="font-bold">{t("cap.connect.reads")}</strong> {reads}
        </li>
        <li>
          <strong className="font-bold">{t("cap.connect.never")}</strong> {never}
        </li>
      </ul>
    </div>
  );
}
