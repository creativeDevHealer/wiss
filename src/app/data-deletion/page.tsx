import type { Metadata } from "next";
import { DocPage } from "@/components/shell/DocPage";
import { richText } from "@/components/ui/rich";
import { brand } from "@/lib/brand";
import { getT } from "@/lib/i18n/server";
import { env } from "@/lib/server/env";
import { PhoneDeletionForm } from "./PhoneDeletionForm";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: t("plat.dataDeletion.title") };
}

/** FR-INT-022: reachable without signing in; the phone form works without an account. */
export default async function DataDeletionPage() {
  const { t, locale } = await getT();
  const privacy = env.privacyContactEmail ?? `privacy@${brand.domain}`;
  const mail = (
    <a href={`mailto:${privacy}`}>
      <bdi>{privacy}</bdi>
    </a>
  );
  const toc = [
    { id: "phone", label: t("plat.dataDeletion.toc.phone") },
    { id: "account", label: t("plat.dataDeletion.toc.account") },
    { id: "timeline", label: t("plat.dataDeletion.toc.timeline") },
    { id: "kept", label: t("plat.dataDeletion.toc.kept") },
  ];

  return (
    <DocPage title={t("plat.dataDeletion.title")} subtitle={t("plat.dataDeletion.subtitle")} toc={toc}>
      <h2 id="phone">{t("plat.dataDeletion.toc.phone")}</h2>
      <p>{richText(locale, "plat.dataDeletion.phoneBody", { stop: <strong>STOP</strong> })}</p>
      <PhoneDeletionForm privacyEmail={privacy} />
      <p>
        {richText(locale, "plat.dataDeletion.emailAlt", {
          email: mail,
          example: <bdi dir="ltr">+972501234567</bdi>,
        })}
      </p>

      <h2 id="account">{t("plat.dataDeletion.toc.account")}</h2>
      <ul>
        <li>{t("plat.dataDeletion.accountInApp")}</li>
        <li>{richText(locale, "plat.dataDeletion.accountNoAccess", { email: mail })}</li>
      </ul>

      <h2 id="timeline">{t("plat.dataDeletion.toc.timeline")}</h2>
      <p>{richText(locale, "plat.dataDeletion.timelineBody", { hours: <bdi>{env.purgeGraceHours}</bdi> })}</p>

      <h2 id="kept">{t("plat.dataDeletion.toc.kept")}</h2>
      <p>{t("plat.dataDeletion.keptBody")}</p>
    </DocPage>
  );
}
