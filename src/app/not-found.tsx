import Link from "next/link";
import { BrandLockup } from "@/lib/brand";
import { getT } from "@/lib/i18n/server";

export default async function NotFound() {
  const { t } = await getT();
  return (
    <main id="main" className="bg-clouds-light grid min-h-dvh place-items-center px-6">
      <div className="w-full max-w-sm rounded-2xl bg-white p-8 text-center shadow-[0_10px_40px_-12px_rgba(15,23,42,0.25)]">
        <div className="flex justify-center">
          <BrandLockup size={46} variant="light" />
        </div>
        <h1 className="mt-6 text-[1.375rem] font-extrabold text-[#0f172a]">{t("plat.notFound.title")}</h1>
        <p className="mt-2 text-[0.9375rem] leading-6 text-[#475569]">{t("plat.notFound.body")}</p>
        <Link
          href="/dashboard"
          className="mt-6 inline-flex h-11 items-center justify-center rounded-xl bg-[var(--color-brand-600)] px-5 text-[0.9375rem] font-bold text-white transition hover:bg-[var(--color-brand-700)]"
        >
          {t("plat.common.backToDashboard")}
        </Link>
      </div>
    </main>
  );
}
