import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { DocPage, Outstanding } from "@/components/shell/DocPage";
import { richText } from "@/components/ui/rich";
import { brand } from "@/lib/brand";
import { getT } from "@/lib/i18n/server";
import type { TKey } from "@/lib/i18n/translate";
import { env } from "@/lib/server/env";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: t("plat.terms.title") };
}

const SECTIONS = [
  { id: "parties", key: "parties" },
  { id: "service", key: "service" },
  { id: "account", key: "account" },
  { id: "consent", key: "consent" },
  { id: "use", key: "use" },
  { id: "content", key: "content" },
  { id: "ai", key: "ai" },
  { id: "processors", key: "processors" },
  { id: "retention", key: "retention" },
  { id: "billing", key: "billing" },
  { id: "changes", key: "changes" },
  { id: "liability", key: "liability" },
  { id: "law", key: "law" },
  { id: "contact", key: "contact" },
] as const;

type SectionKey = (typeof SECTIONS)[number]["key"];

/**
 * Terms of use — a structured draft. FR-CAP-041 (the user's responsibility for
 * participant consent), with the storage and sub-processor facts pointing at
 * /privacy, which renders them from configuration. The wording of liability,
 * governing law and the rest is counsel's, and the page says so in every
 * interface language (C22).
 */
export default async function TermsPage() {
  const { t, locale } = await getT();
  const heading = (key: SectionKey) => t(`plat.terms.toc.${key}` as const);
  const r = (key: TKey, vars?: Record<string, ReactNode>) => richText(locale, key, vars);
  const toc = SECTIONS.map((s) => ({ id: s.id, label: heading(s.key) }));
  const support = env.supportContactEmail ?? `support@${brand.domain}`;
  const feePercent = env.cancellationFeePercent;
  const feeCap = Math.round(env.cancellationFeeCapAgorot / 100);

  return (
    <DocPage title={t("plat.terms.title")} subtitle={t("plat.terms.subtitle")} toc={toc} draft={t("plat.terms.draft")}>
      <h2 id="parties">{heading("parties")}</h2>
      <p>
        {r("plat.terms.parties", {
          entity: env.legalEntityName ? (
            <bdi>{env.legalEntityName}</bdi>
          ) : (
            <Outstanding what={t("plat.legalPages.companyName")} />
          ),
          id: env.legalEntityId ? r("plat.legalPages.entityIdParen", { id: <bdi>{env.legalEntityId}</bdi> }) : null,
        })}
      </p>

      <h2 id="service">{heading("service")}</h2>
      <p>{t("plat.terms.service")}</p>

      <h2 id="account">{heading("account")}</h2>
      <ul>
        <li>{t("plat.terms.account1")}</li>
        <li>{t("plat.terms.account2")}</li>
      </ul>

      <h2 id="consent">{heading("consent")}</h2>
      <p>{r("plat.terms.consent", { strong: <strong>{t("plat.terms.consentStrong")}</strong> })}</p>
      <ul>
        <li>{t("plat.terms.consent1")}</li>
        <li>{r("plat.terms.consent2", { bot: <bdi>{brand.botDisplayName}</bdi> })}</li>
        <li>{t("plat.terms.consent3")}</li>
        <li>{t("plat.terms.consent4")}</li>
      </ul>

      <h2 id="use">{heading("use")}</h2>
      <ul>
        <li>{t("plat.terms.use1")}</li>
        <li>{t("plat.terms.use2")}</li>
        <li>{t("plat.terms.use3")}</li>
      </ul>

      <h2 id="content">{heading("content")}</h2>
      <p>{t("plat.terms.content")}</p>

      <h2 id="ai">{heading("ai")}</h2>
      <p>{t("plat.terms.ai")}</p>

      <h2 id="processors">{heading("processors")}</h2>
      <p>
        {r("plat.terms.processors", {
          link: <Link href="/privacy#subprocessors">{t("plat.terms.privacyLink")}</Link>,
        })}
      </p>

      <h2 id="retention">{heading("retention")}</h2>
      <p>{r("plat.terms.retention", { link: <Link href="/privacy#retention">{t("plat.terms.privacyLink")}</Link> })}</p>

      <h2 id="billing">{heading("billing")}</h2>
      <p>
        {r("plat.terms.billing", {
          percent: <bdi>{feePercent}%</bdi>,
          cap: <bdi>{t("plat.terms.feeCap", { amount: feeCap })}</bdi>,
        })}
      </p>

      <h2 id="changes">{heading("changes")}</h2>
      <p>{t("plat.terms.changes")}</p>

      <h2 id="liability">{heading("liability")}</h2>
      <p>{t("plat.terms.liability")}</p>

      <h2 id="law">{heading("law")}</h2>
      <p>{t("plat.terms.law")}</p>

      <h2 id="contact">{heading("contact")}</h2>
      <p>
        <a href={`mailto:${support}`}>
          <bdi>{support}</bdi>
        </a>
      </p>
    </DocPage>
  );
}
