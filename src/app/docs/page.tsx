import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { DocPage } from "@/components/shell/DocPage";
import { richText } from "@/components/ui/rich";
import { brand } from "@/lib/brand";
import { getT } from "@/lib/i18n/server";
import type { TKey } from "@/lib/i18n/translate";
import { LANGUAGE_POLICY } from "@/lib/language-policy";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: t("plat.docs.title") };
}

const SECTIONS = [
  { id: "getting-started", key: "gettingStarted" },
  { id: "platforms", key: "platforms" },
  { id: "routes", key: "routes" },
  { id: "language", key: "language" },
  { id: "assistant", key: "assistant" },
  { id: "after", key: "after" },
  { id: "delivery", key: "delivery" },
  { id: "permissions", key: "permissions" },
  { id: "disconnect", key: "disconnect" },
  { id: "delete", key: "delete" },
] as const;

type SectionKey = (typeof SECTIONS)[number]["key"];

/** The user guide: one scrolling page with contents, in the interface language (C22). */
export default async function DocsPage() {
  const { t, locale } = await getT();
  const heading = (key: SectionKey) => t(`plat.docs.toc.${key}` as const);
  const r = (key: TKey, vars?: Record<string, ReactNode>) => richText(locale, key, vars);
  const toc = SECTIONS.map((s) => ({ id: s.id, label: heading(s.key) }));

  return (
    <DocPage title={t("plat.docs.title")} subtitle={t("plat.docs.subtitle")} toc={toc}>
      <h2 id="getting-started">{heading("gettingStarted")}</h2>
      <ol>
        <li>{t("plat.docs.start1")}</li>
        <li>{t("plat.docs.start2")}</li>
        <li>{t("plat.docs.start3")}</li>
      </ol>

      <h2 id="platforms">{heading("platforms")}</h2>
      <h3>Zoom</h3>
      <p>{t("plat.docs.zoom")}</p>
      <h3>Google Meet</h3>
      <p>{t("plat.docs.meet")}</p>
      <h3>Microsoft Teams</h3>
      <p>{t("plat.docs.teams")}</p>
      <h3>{t("plat.docs.gcalTitle")}</h3>
      <p>{t("plat.docs.gcal")}</p>

      <h2 id="routes">{heading("routes")}</h2>
      <ul>
        <li>
          <strong>{t("plat.docs.routeCalendarTitle")}</strong> {t("plat.docs.routeCalendar")}
        </li>
        <li>
          <strong>{t("plat.docs.routeLinkTitle")}</strong> {t("plat.docs.routeLink")}
        </li>
        <li>
          <strong>{t("plat.docs.routeRecordTitle")}</strong> {t("plat.docs.routeRecord")}
        </li>
      </ul>

      <h2 id="language">{heading("language")}</h2>
      <p>{LANGUAGE_POLICY[locale]}</p>

      <h2 id="assistant">{heading("assistant")}</h2>
      <p>{t("plat.docs.assistant1")}</p>
      <p>{t("plat.docs.assistant2")}</p>

      <h2 id="after">{heading("after")}</h2>
      <ul>
        <li>{t("plat.docs.after1")}</li>
        <li>{t("plat.docs.after2")}</li>
        <li>{t("plat.docs.after3")}</li>
        <li>{t("plat.docs.after4")}</li>
        <li>{t("plat.docs.after5")}</li>
      </ul>

      <h2 id="delivery">{heading("delivery")}</h2>
      <ul>
        <li>
          <strong>{t("plat.docs.deliveryEmailTitle")}</strong> {t("plat.docs.deliveryEmail")}
        </li>
        <li>
          <strong>{t("plat.docs.deliveryWhatsappTitle")}</strong> {t("plat.docs.deliveryWhatsapp")}
        </li>
        <li>
          <strong>{t("plat.docs.deliveryInAppTitle")}</strong> {t("plat.docs.deliveryInApp")}
        </li>
      </ul>

      <h2 id="permissions">{heading("permissions")}</h2>
      <ul>
        <li>
          <strong>{t("plat.docs.permCalendarTitle")}</strong> {t("plat.docs.permCalendar")}
        </li>
        <li>
          <strong>Zoom:</strong> {t("plat.docs.permZoom")}
        </li>
        <li>
          <strong>{t("plat.docs.permMicTitle")}</strong> {t("plat.docs.permMic")}
        </li>
        <li>
          <strong>{t("plat.docs.permBotTitle")}</strong>{" "}
          {r("plat.docs.permBot", { bot: <bdi>{brand.botDisplayName}</bdi> })}
        </li>
      </ul>

      <h2 id="disconnect">{heading("disconnect")}</h2>
      <p>
        {r("plat.docs.disconnect", {
          link: <Link href="/settings?tab=integrations">{t("plat.docs.disconnectLink")}</Link>,
        })}
      </p>

      <h2 id="delete">{heading("delete")}</h2>
      <ul>
        <li>{t("plat.docs.delete1")}</li>
        <li>{t("plat.docs.delete2")}</li>
        <li>{r("plat.docs.delete3", { link: <Link href="/settings?tab=security">{t("plat.docs.delete3Link")}</Link> })}</li>
        <li>{r("plat.docs.delete4", { link: <Link href="/data-deletion">{t("plat.docs.delete4Link")}</Link> })}</li>
      </ul>
    </DocPage>
  );
}
