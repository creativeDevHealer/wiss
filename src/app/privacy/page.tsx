import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { ConsentBanner } from "@/components/shell/ConsentBanner";
import { DocPage, Outstanding } from "@/components/shell/DocPage";
import { richText } from "@/components/ui/rich";
import { brand } from "@/lib/brand";
import { getT } from "@/lib/i18n/server";
import type { TKey } from "@/lib/i18n/translate";
import { storageInventory, subprocessors } from "@/lib/legal";
import { capabilities, env } from "@/lib/server/env";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: t("plat.privacy.title") };
}

const cell = "border-b border-[var(--line)] px-3 py-2 text-start align-top text-[0.8125rem] leading-6";
const head = `${cell} font-bold text-[var(--ink)]`;

const SECTIONS = [
  { id: "controller", key: "controller" },
  { id: "collected", key: "collected" },
  { id: "purposes", key: "purposes" },
  { id: "ownership", key: "ownership" },
  { id: "subprocessors", key: "subprocessors" },
  { id: "transfers", key: "transfers" },
  { id: "storage", key: "storage" },
  { id: "retention", key: "retention" },
  { id: "security", key: "security" },
  { id: "rights", key: "rights" },
  { id: "voice", key: "voice" },
  { id: "contact", key: "contact" },
] as const;

type SectionKey = (typeof SECTIONS)[number]["key"];

/**
 * The privacy page. NFR-041–047.
 *
 * Two layers. The facts — which providers process what and where, every cookie
 * and storage key, the retention periods — come from src/lib/legal.ts and this
 * deployment's configuration, so they cannot drift from the product. Published
 * as final at the owner's request (no draft notice); the controller's name,
 * number and address come from LEGAL_*, and each one not configured still
 * shows as outstanding.
 */
export default async function PrivacyPage() {
  const { t, locale } = await getT();
  const caps = capabilities();
  const heading = (key: SectionKey) => t(`plat.privacy.toc.${key}` as const);
  const r = (key: TKey, vars?: Record<string, ReactNode>) => richText(locale, key, vars);
  const toc = SECTIONS.map((s) => ({ id: s.id, label: heading(s.key) }));

  const providers = subprocessors(
    {
      hostingProvider: env.hostingProvider,
      hostingRegion: env.hostingRegion,
      dataRegion: env.dataRegion,
      regions: env.subprocessorRegions,
      botProvider: env.botProvider,
      botTranscription: env.attendeeTranscription,
      botApiUrl: env.vexaApiUrl,
      asrProvider: env.asrProvider,
      asrFallbackProvider: env.asrFallbackProvider,
      llmProvider: env.llmProvider,
      whatsappProvider: env.whatsappProvider,
      microsoftConfigured: caps.microsoft,
    },
    locale,
  );
  const storage = storageInventory(env.supabaseUrlOrNull, locale);
  const privacyEmail = env.privacyContactEmail ?? `privacy@${brand.domain}`;
  const graceHours = env.purgeGraceHours;
  const mail = (
    <a href={`mailto:${privacyEmail}`}>
      <bdi>{privacyEmail}</bdi>
    </a>
  );

  return (
    <DocPage title={t("plat.privacy.title")} subtitle={t("plat.privacy.subtitle")} toc={toc}>
      <ConsentBanner />
      <h2 id="controller">{heading("controller")}</h2>
      <p>
        {r("plat.privacy.controller", {
          entity: env.legalEntityName ? (
            <bdi>{env.legalEntityName}</bdi>
          ) : (
            <Outstanding what={t("plat.legalPages.companyName")} />
          ),
          id: env.legalEntityId ? r("plat.legalPages.entityId", { id: <bdi>{env.legalEntityId}</bdi> }) : null,
          address: env.legalAddress ? <>, {env.legalAddress}</> : null,
          email: mail,
        })}
      </p>

      <h2 id="collected">{heading("collected")}</h2>
      <ul>
        <li>{t("plat.privacy.collected1")}</li>
        <li>{t("plat.privacy.collected2")}</li>
        <li>{t("plat.privacy.collected3")}</li>
        <li>{t("plat.privacy.collected4")}</li>
        <li>{t("plat.privacy.collected5")}</li>
        <li>{t("plat.privacy.collected6")}</li>
      </ul>

      <h2 id="purposes">{heading("purposes")}</h2>
      <ul>
        <li>{t("plat.privacy.purposes1")}</li>
        <li>{t("plat.privacy.purposes2")}</li>
        <li>{t("plat.privacy.purposes3")}</li>
        <li>{t("plat.privacy.purposes4")}</li>
        <li>{t("plat.privacy.purposes5")}</li>
      </ul>

      <h2 id="ownership">{heading("ownership")}</h2>
      <p>{t("plat.privacy.ownership")}</p>

      <h2 id="subprocessors">{heading("subprocessors")}</h2>
      <p>{t("plat.privacy.subprocessorsIntro")}</p>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse">
          <thead>
            <tr>
              <th className={head}>{t("plat.privacy.colProvider")}</th>
              <th className={head}>{t("plat.privacy.colRole")}</th>
              <th className={head}>{t("plat.privacy.colData")}</th>
              <th className={head}>{t("plat.privacy.colLocation")}</th>
              <th className={head}>{t("plat.privacy.colWhen")}</th>
              <th className={head}>{t("plat.privacy.colActive")}</th>
            </tr>
          </thead>
          <tbody>
            {providers.map((s) => (
              <tr key={s.key}>
                <td className={cell}>
                  <bdi>{s.name}</bdi>
                </td>
                <td className={cell}>{s.role}</td>
                <td className={cell}>{s.data}</td>
                <td className={cell}>
                  {s.location ? <bdi>{s.location}</bdi> : <Outstanding what={t("plat.privacy.locationWhat")} />}
                </td>
                <td className={cell}>{s.when}</td>
                <td className={cell}>{s.active ? t("plat.privacy.yes") : t("plat.privacy.no")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2 id="transfers">{heading("transfers")}</h2>
      <p>{t("plat.privacy.transfers")}</p>

      <h2 id="storage">{heading("storage")}</h2>
      <p>{t("plat.privacy.storageIntro")}</p>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse">
          <thead>
            <tr>
              <th className={head}>{t("plat.privacy.colName")}</th>
              <th className={head}>{t("plat.privacy.colKind")}</th>
              <th className={head}>{t("plat.privacy.colPurpose")}</th>
              <th className={head}>{t("plat.privacy.colLifetime")}</th>
              <th className={head}>{t("plat.privacy.colCategory")}</th>
            </tr>
          </thead>
          <tbody>
            {storage.map((s) => (
              <tr key={s.name}>
                <td className={cell}>
                  <bdi dir="ltr">{s.name}</bdi>
                </td>
                <td className={cell}>{s.kind}</td>
                <td className={cell}>{s.purpose}</td>
                <td className={cell}>{s.lifetime}</td>
                <td className={cell}>
                  {s.category === "necessary" ? t("plat.privacy.necessary") : s.category === "marketing" ? (locale === "he" ? "מדידת פרסום, רק בהסכמה נפרדת" : "Ad measurement, separate consent required") : t("plat.privacy.preference")}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2 id="retention">{heading("retention")}</h2>
      <ul>
        <li>{t("plat.privacy.retention1")}</li>
        <li>{t("plat.privacy.retention2")}</li>
        <li>{r("plat.privacy.retention3", { hours: <bdi>{graceHours}</bdi> })}</li>
        <li>{t("plat.privacy.retention4")}</li>
        <li>{t("plat.privacy.retention5")}</li>
        <li>{t("plat.privacy.retention6")}</li>
      </ul>

      <h2 id="security">{heading("security")}</h2>
      <ul>
        <li>{t("plat.privacy.security1")}</li>
        <li>{t("plat.privacy.security2")}</li>
        <li>{t("plat.privacy.security3")}</li>
        <li>{t("plat.privacy.security4")}</li>
      </ul>

      <h2 id="rights">{heading("rights")}</h2>
      <ul>
        <li>
          <strong>{t("plat.privacy.rightsAccessTitle")}</strong>{" "}
          {r("plat.privacy.rightsAccess", {
            link: <Link href="/settings?tab=security">{t("plat.privacy.rightsAccessLink")}</Link>,
          })}
        </li>
        <li>
          <strong>{t("plat.privacy.rightsCorrectTitle")}</strong>{" "}
          {r("plat.privacy.rightsCorrect", { link: <Link href="/settings">{t("plat.privacy.rightsCorrectLink")}</Link> })}
        </li>
        <li>
          <strong>{t("plat.privacy.rightsDeleteTitle")}</strong>{" "}
          {r("plat.privacy.rightsDelete", {
            account: <Link href="/settings?tab=security">{t("plat.privacy.rightsDeleteAccountLink")}</Link>,
            phone: <Link href="/data-deletion">{t("plat.privacy.rightsDeletePhoneLink")}</Link>,
          })}
        </li>
        <li>
          <strong>{t("plat.privacy.rightsWithdrawTitle")}</strong> {t("plat.privacy.rightsWithdraw")}
        </li>
        <li>
          <strong>{t("plat.privacy.rightsComplainTitle")}</strong> {r("plat.privacy.rightsComplain", { email: mail })}
        </li>
      </ul>

      <h2 id="voice">{heading("voice")}</h2>
      <p>{t("plat.privacy.voice")}</p>

      <h2 id="contact">{heading("contact")}</h2>
      <p>{r("plat.privacy.contactBody", { email: mail })}</p>
    </DocPage>
  );
}
