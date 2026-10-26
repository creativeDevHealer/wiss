"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/store";
import { useT } from "@/lib/i18n/client";
import { Button } from "@/components/ui/Button";
import { useRecordingConsent } from "./ConsentDialog";

/** Existing calendar connections must not look ready while recording is blocked. */
export function RecordingSetupBanner() {
  const t = useT();
  const [required, setRequired] = useState(false);
  const consent = useRecordingConsent();
  useEffect(() => {
    let active = true;
    const check = () => void api<{ accepted: boolean }>("/capture/consent")
      .then(result => { if (active) setRequired(!result.accepted); })
      .catch(() => { /* A network failure is not proof of missing consent. */ });
    check();
    window.addEventListener("focus", check);
    return () => { active = false; window.removeEventListener("focus", check); };
  }, []);
  if (!required) return null;
  const he = t.locale === "he";
  return <>
    <section aria-label={he ? "השלמת הגדרת ההקלטה" : "Complete recording setup"}
      className="m-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--line)] bg-[var(--tint-brand)] p-4">
      <p className="text-sm text-[var(--ink)]">
        {he ? "עוד אישור קצר לפני שוויס יוכל להצטרף ולהקליט את הפגישות שלכם." : "One quick approval is needed before Wiss can join and record your meetings."}
      </p>
      <Button onClick={async () => { if (await consent.ensure()) setRequired(false); }}>
        {he ? "השלמת אישור הקלטה" : "Approve recording"}
      </Button>
    </section>
    {consent.dialog}
  </>;
}
