import type { Metadata } from "next";
import type { ReactNode } from "react";
import { DocPage, Outstanding } from "@/components/shell/DocPage";
import { richText } from "@/components/ui/rich";
import { brand } from "@/lib/brand";
import { INTL_LOCALE, type Locale } from "@/lib/i18n/config";
import { getT } from "@/lib/i18n/server";
import type { TKey } from "@/lib/i18n/translate";
import { env } from "@/lib/server/env";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: t("plat.accessibility.title") };
}

const SECTIONS = [
  { id: "level", key: "level" },
  { id: "implemented", key: "implemented" },
  { id: "limitations", key: "limitations" },
  { id: "alternatives", key: "alternatives" },
  { id: "contact", key: "contact" },
] as const;

type SectionKey = (typeof SECTIONS)[number]["key"];

/** A long date in the interface language for a configured YYYY-MM-DD; the raw value if it is not one. */
function longDate(value: string | undefined, locale: Locale): string | null {
  if (!value) return null;
  const d = new Date(`${value}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return value;
  return new Intl.DateTimeFormat(INTL_LOCALE[locale], {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "Asia/Jerusalem",
  }).format(d);
}

/**
 * The accessibility statement. NFR-010, NFR-015 — Equal Rights for Persons
 * with Disabilities (Service Accessibility Adjustments) Regulations, 2013,
 * which require a named coordinator with contact details and the date of the
 * last review. Those come from configuration (ACCESSIBILITY_*); a field that is
 * not configured is shown as outstanding, never filled with an invented value.
 */
export default async function AccessibilityPage() {
  const { t, locale } = await getT();
  const heading = (key: SectionKey) => t(`plat.accessibility.toc.${key}` as const);
  const r = (key: TKey, vars?: Record<string, ReactNode>) => richText(locale, key, vars);
  const toc = SECTIONS.map((s) => ({ id: s.id, label: heading(s.key) }));
  const email = env.accessibilityCoordinatorEmail ?? `accessibility@${brand.domain}`;
  const audited = longDate(env.accessibilityLastAudit, locale);

  return (
    <DocPage
      title={t("plat.accessibility.title")}
      subtitle={t("plat.accessibility.subtitle")}
      toc={toc}
      updated={audited ?? undefined}
    >
      <h2 id="level">{heading("level")}</h2>
      <p>{r("plat.accessibility.level", { wcag: <bdi>WCAG 2.1</bdi>, aa: <bdi>AA</bdi> })}</p>

      <h2 id="implemented">{heading("implemented")}</h2>
      <ul>
        <li>{t("plat.accessibility.impl1")}</li>
        <li>{t("plat.accessibility.impl2")}</li>
        <li>{t("plat.accessibility.impl3")}</li>
        <li>{t("plat.accessibility.impl4")}</li>
        <li>{t("plat.accessibility.impl5")}</li>
        <li>{t("plat.accessibility.impl6")}</li>
        <li>{t("plat.accessibility.impl7")}</li>
        <li>{t("plat.accessibility.impl8")}</li>
      </ul>

      <h2 id="limitations">{heading("limitations")}</h2>
      <ul>
        <li>{t("plat.accessibility.lim1")}</li>
        <li>{t("plat.accessibility.lim2")}</li>
        <li>{t("plat.accessibility.lim3")}</li>
      </ul>

      <h2 id="alternatives">{heading("alternatives")}</h2>
      <p>{t("plat.accessibility.alternatives")}</p>

      <h2 id="contact">{heading("contact")}</h2>
      <ul>
        <li>
          {r("plat.accessibility.coordinator", {
            name: env.accessibilityCoordinatorName ? (
              <bdi>{env.accessibilityCoordinatorName}</bdi>
            ) : (
              <Outstanding what={t("plat.accessibility.coordinatorWhat")} />
            ),
          })}
        </li>
        <li>
          {r("plat.accessibility.phone", {
            phone: env.accessibilityCoordinatorPhone ? (
              <a href={`tel:${env.accessibilityCoordinatorPhone.replace(/[^\d+]/g, "")}`}>
                <bdi dir="ltr">{env.accessibilityCoordinatorPhone}</bdi>
              </a>
            ) : (
              <Outstanding what={t("plat.accessibility.phoneWhat")} />
            ),
          })}
        </li>
        <li>
          {r("plat.accessibility.email", {
            email: (
              <a href={`mailto:${email}`}>
                <bdi>{email}</bdi>
              </a>
            ),
          })}
        </li>
        <li>
          {r("plat.accessibility.audited", {
            date: audited ? <bdi>{audited}</bdi> : <Outstanding what={t("plat.accessibility.auditedWhat")} />,
          })}
        </li>
      </ul>
      <p>{t("plat.accessibility.report")}</p>
    </DocPage>
  );
}
