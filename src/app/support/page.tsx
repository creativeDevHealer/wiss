import type { Metadata } from "next";
import Link from "next/link";
import { DocPage } from "@/components/shell/DocPage";
import { richText } from "@/components/ui/rich";
import { brand } from "@/lib/brand";
import { getT } from "@/lib/i18n/server";
import { LANGUAGE_POLICY } from "@/lib/language-policy";
import { env } from "@/lib/server/env";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: t("plat.support.title") };
}

export default async function SupportPage() {
  const { t, locale } = await getT();
  const support = env.supportContactEmail ?? `support@${brand.domain}`;
  const toc = [
    { id: "contact", label: t("plat.support.tocContact") },
    { id: "faq", label: t("plat.support.tocFaq") },
    { id: "reviewers", label: "For marketplace reviewers" },
  ];
  const faq = [
    {
      q: t("plat.support.q1"),
      // FR-ASR-004: the one policy sentence, identical on every surface that states it.
      a: LANGUAGE_POLICY[locale],
    },
    { q: t("plat.support.q2"), a: t("plat.support.a2") },
    { q: t("plat.support.q3"), a: t("plat.support.a3") },
    { q: t("plat.support.q4"), a: t("plat.support.a4") },
    { q: t("plat.support.q5"), a: t("plat.support.a5") },
    { q: t("plat.support.q6"), a: t("plat.support.a6") },
  ];

  return (
    <DocPage title={t("plat.support.title")} subtitle={t("plat.support.subtitle")} toc={toc}>
      <h2 id="contact">{t("plat.support.tocContact")}</h2>
      <p>
        {richText(locale, "plat.support.contact", {
          email: (
            <a href={`mailto:${support}`}>
              <bdi>{support}</bdi>
            </a>
          ),
          hours: <bdi>09:00–18:00</bdi>,
          link: <Link href="/accessibility">{t("plat.support.accessibilityLink")}</Link>,
        })}
      </p>

      <h2 id="faq">{t("plat.support.tocFaq")}</h2>
      <div className="mt-2 divide-y divide-[var(--line)] overflow-hidden rounded-2xl border border-[var(--line)]">
        {faq.map((f) => (
          <details key={f.q} className="group">
            <summary className="cursor-pointer list-none px-4 py-3.5 text-[0.9375rem] font-semibold text-[var(--ink)] transition hover:bg-[var(--sunken)]">
              {f.q}
            </summary>
            <div className="px-4 pb-4 text-[0.875rem] leading-6 text-[var(--muted)]">{f.a}</div>
          </details>
        ))}
      </div>

      {/* Written for marketplace review teams, in English whatever the interface language. */}
      <section lang="en" dir="ltr" className="text-start">
        <h2 id="reviewers">For marketplace reviewers</h2>
        <p>
          This product joins meetings as a clearly named participant to transcribe and summarise them for the
          account owner. It requests read-only calendar scope and the connected user&apos;s own meeting list. It
          never accesses provider-side recordings, cloud transcripts, chat, files, or other users&apos; data.
          Removal is available in-app and from the marketplace listing; tokens are deleted immediately on
          either. Support: <bdi>{support}</bdi>.
        </p>
      </section>
    </DocPage>
  );
}
