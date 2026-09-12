"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import {
  CloudUpload,
  FileText,
  Link2,
  Lightbulb,
  MessageSquareQuote,
  Mic,
  Shield,
  Sparkles,
  Users,
} from "@/components/icons";
import { LocaleSwitch } from "@/components/auth/LocaleSwitch";
import { BrandLockup } from "@/lib/brand";
import { useStore } from "@/lib/store";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";

/**
 * The signed-out landing page (§14). Middleware sends a signed-in visitor
 * straight to the dashboard; the effect below is the same rule for the rare
 * case middleware could not tell (auth unconfigured at the edge).
 *
 * Copy is this product's own. What it says is what the product does: Free
 * really needs no card, recordings really are served only by signed links,
 * summaries really go only to the owner by default (FR-ONB-005).
 */

const FEATURES = [
  { key: "transcript", icon: FileText },
  { key: "summary", icon: Sparkles },
  { key: "ask", icon: MessageSquareQuote },
  { key: "assistant", icon: Lightbulb },
  { key: "privacy", icon: Shield },
  { key: "team", icon: Users },
] as const;

const HOW = [
  { key: "one", icons: [Link2, Mic, CloudUpload] },
  { key: "two", icons: [Sparkles] },
  { key: "three", icons: [MessageSquareQuote] },
] as const;

const FOOTER = [
  ["/docs", "docs"],
  ["/support", "support"],
  ["/pricing", "pricing"],
  ["/privacy", "privacy"],
  ["/terms", "terms"],
  ["/accessibility", "accessibility"],
  ["/data-deletion", "dataDeletion"],
] as const;

export default function Landing() {
  const t = useT();
  const router = useRouter();
  const { ready, signedIn } = useStore();

  useEffect(() => {
    if (ready && signedIn) router.replace("/dashboard");
  }, [ready, signedIn, router]);

  return (
    <div className="min-h-dvh bg-[var(--page)] text-[var(--ink)]">
      <header className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-5 py-4">
        <Link href="/" className="rounded-lg focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]">
          <BrandLockup size={40} priority />
        </Link>
        <nav className="flex items-center gap-1.5 sm:gap-3">
          <LocaleSwitch className="text-[var(--ink-2)]" />
          <Link
            href="/login"
            className="rounded-lg px-3 py-2 text-[0.875rem] font-medium text-[var(--ink-2)] transition hover:bg-[var(--sunken)] hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
          >
            {t("landing.signIn")}
          </Link>
          <Link
            href="/register"
            className="rounded-xl bg-[var(--color-brand-600)] px-4 py-2 text-[0.875rem] font-bold text-white transition hover:bg-[var(--color-brand-700)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-500)]"
          >
            {t("landing.register")}
          </Link>
        </nav>
      </header>

      <main id="main">
        <section className="bg-clouds relative overflow-hidden">
          <div className="mx-auto max-w-4xl px-5 py-16 text-center sm:py-24">
            <h1 className="text-balance text-[2rem] font-extrabold leading-tight tracking-tight text-[var(--ink)] sm:text-[2.75rem]">
              {t("landing.heroTitle")}
            </h1>
            <p className="mx-auto mt-5 max-w-2xl text-[1rem] leading-7 text-[var(--ink-2)] sm:text-[1.0625rem]">
              {t.rich("landing.heroSub", {})}
            </p>
            <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
              <Link
                href="/register"
                className="inline-flex h-12 items-center rounded-xl bg-[var(--color-brand-600)] px-6 text-[0.9375rem] font-bold text-white shadow-[var(--shadow-lift)] transition hover:bg-[var(--color-brand-700)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-500)]"
              >
                {t("landing.ctaPrimary")}
              </Link>
              <Link
                href="/login"
                className="inline-flex h-12 items-center rounded-xl border border-[var(--line-strong)] bg-[var(--surface)] px-6 text-[0.9375rem] font-bold text-[var(--ink)] transition hover:border-[var(--color-brand-300)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-500)]"
              >
                {t("landing.ctaSecondary")}
              </Link>
            </div>
            <p className="mt-3 text-[0.8125rem] text-[var(--muted)]">{t("landing.noCard")}</p>
          </div>
        </section>

        <section aria-labelledby="features-title" className="mx-auto max-w-6xl px-5 py-16">
          <h2 id="features-title" className="text-center text-[1.5rem] font-extrabold text-[var(--ink)]">
            {t("landing.featuresTitle")}
          </h2>
          <ul className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {FEATURES.map(({ key, icon: Icon }) => (
              <li key={key} className="surface flex gap-4 p-5">
                <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-[var(--tint-brand)] text-[var(--accent-brand)]">
                  <Icon size={19} />
                </span>
                <div className="min-w-0">
                  <h3 className="text-[0.9375rem] font-bold text-[var(--ink)]">
                    {t(`landing.features.${key}.title` as TKey)}
                  </h3>
                  <p className="mt-1 text-[0.875rem] leading-6 text-[var(--ink-2)]">
                    {t(`landing.features.${key}.body` as TKey)}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        </section>

        <section aria-labelledby="how-title" className="bg-[var(--surface)] py-16">
          <div className="mx-auto max-w-5xl px-5">
            <h2 id="how-title" className="text-center text-[1.5rem] font-extrabold text-[var(--ink)]">
              {t("landing.howTitle")}
            </h2>
            <ol className="mt-8 grid gap-6 sm:grid-cols-3">
              {HOW.map(({ key, icons }, i) => (
                <li key={key} className="text-center">
                  <span className="mx-auto grid size-9 place-items-center rounded-full bg-[var(--color-brand-600)] text-[0.875rem] font-bold text-white">
                    <bdi>{i + 1}</bdi>
                  </span>
                  <div className="mt-3 flex justify-center gap-2 text-[var(--accent-brand)]" aria-hidden>
                    {icons.map((Icon, j) => (
                      <Icon key={j} size={18} />
                    ))}
                  </div>
                  <h3 className="mt-2 text-[0.9375rem] font-bold text-[var(--ink)]">{t(`landing.how.${key}.title` as TKey)}</h3>
                  <p className="mt-1 text-[0.875rem] leading-6 text-[var(--ink-2)]">{t(`landing.how.${key}.body` as TKey)}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section className="mx-auto max-w-4xl px-5 py-16 text-center">
          <h2 className="text-[1.5rem] font-extrabold text-[var(--ink)]">{t("landing.bottomTitle")}</h2>
          <Link
            href="/register"
            className="mt-6 inline-flex h-12 items-center rounded-xl bg-[var(--color-brand-600)] px-6 text-[0.9375rem] font-bold text-white transition hover:bg-[var(--color-brand-700)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-500)]"
          >
            {t("landing.bottomCta")}
          </Link>
        </section>
      </main>

      <footer className="border-t border-[var(--line)]">
        <nav aria-label={t("landing.footer.nav")} className="mx-auto flex max-w-6xl flex-wrap items-center justify-center gap-x-5 gap-y-2 px-5 py-6 text-[0.8125rem] text-[var(--muted)]">
          {FOOTER.map(([href, key]) => (
            <Link key={href} href={href} className="hover:text-[var(--ink)] hover:underline">
              {t(`landing.footer.${key}` as TKey)}
            </Link>
          ))}
        </nav>
      </footer>
    </div>
  );
}
