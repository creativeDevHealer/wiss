"use client";

import { useParams } from "next/navigation";
import { RecipientsPanel } from "@/components/delivery/RecipientsPanel";
import { PageHeader } from "@/components/shell/PageHeader";
import { useT } from "@/lib/i18n/client";

/**
 * /deliveries/confirm/[id] — where the "confirm the recipients" notification
 * leads. FR-DLV-003: the exact address list, and a confirmation given once per
 * workspace before a summary goes to every participant.
 */
export default function ConfirmRecipientsPage() {
  const t = useT();
  const params = useParams<{ id: string }>();
  const id = params?.id ?? "";

  return (
    <>
      <PageHeader
        title={t("cap.confirm.title")}
        subtitle={t("cap.confirm.subtitle")}
        backHref={id ? `/meetings/${id}` : "/dashboard"}
        width="narrow"
      />
      <main id="main" className="mx-auto max-w-3xl space-y-4 px-6 py-8">
        <p className="text-[0.875rem] leading-6 text-[var(--ink-2)]">{t("cap.confirm.body")}</p>
        {id ? <RecipientsPanel sessionId={id} highlightConfirm /> : null}
      </main>
    </>
  );
}
