"use client";

import { use, useEffect, useState } from "react";
import { Spinner } from "@/components/ui/Spinner";
import { Button, ButtonLink } from "@/components/ui/Button";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { api, ApiError } from "@/lib/store";
import { formatAgorot, formatIsraelDate } from "@/lib/usePlans";

/**
 * An Israeli tax document, laid out for paper. FR-BIL-015.
 *
 * A tax invoice/receipt for a paid charge, a tax credit note for a refund:
 * sequential number within its series, date of issue, the supplier's name, VAT
 * number and address, the customer's details, the description, and net, VAT
 * and gross in shekels. The document is issued on the server when the payment
 * is confirmed and never changes afterwards; this page only renders it — its
 * labels in the interface language (C22), the issued description as issued.
 *
 * Download is the browser's print-to-PDF, as with meeting exports: it lays out
 * Hebrew right-to-left correctly, where server-side PDF libraries do not.
 */

interface Party {
  name: string;
  tax_id: string | null;
  address: string | null;
  email: string | null;
}

interface TaxDocument {
  id: string;
  kind: "invoice_receipt" | "credit_note";
  series: string;
  number: number;
  issued_at: string;
  supplier: Party;
  customer: Party;
  description: string;
  net_agorot: number;
  vat_agorot: number;
  gross_agorot: number;
  vat_rate: number;
  currency: string;
  psp_payment_ref: string | null;
  related_number: number | null;
  paid_at: string;
}

export default function TaxDocumentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const t = useT();
  const [doc, setDoc] = useState<TaxDocument | null>(null);
  const [failed, setFailed] = useState<TKey | null>(null);

  useEffect(() => {
    let cancelled = false;
    api<TaxDocument>(`/billing/tax-documents/${encodeURIComponent(id)}`)
      .then((d) => !cancelled && setDoc(d))
      .catch((err) => {
        if (cancelled) return;
        setFailed(
          err instanceof ApiError && err.status === 404
            ? "plat.invoice.notFound"
            : err instanceof ApiError && (err.status === 403 || err.code === "forbidden")
              ? "plat.invoice.forbidden"
              : err instanceof ApiError && err.status === 401
                ? "plat.invoice.signIn"
                : "plat.invoice.failed",
        );
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  if (failed) {
    return (
      <main id="main" className="mx-auto max-w-xl px-6 py-16 text-center" dir={t.dir}>
        <p role="alert" className="text-[0.9375rem] text-[var(--color-danger)]">
          {t(failed)}
        </p>
        <ButtonLink href="/settings?tab=billing" variant="secondary" size="sm" className="mt-4">
          {t("plat.common.toBillingSettings")}
        </ButtonLink>
      </main>
    );
  }
  if (!doc) {
    return (
      <div className="grid min-h-dvh place-items-center" aria-busy="true">
        <Spinner label={t("plat.invoice.loading")} />
      </div>
    );
  }

  const credit = doc.kind === "credit_note";
  const title = t(credit ? "plat.invoice.titleCredit" : "plat.invoice.titleInvoice");
  const currency = doc.currency.toUpperCase() === "ILS" ? "₪" : doc.currency.toUpperCase();
  const money = (agorot: number) =>
    currency === "₪"
      ? formatAgorot(agorot, t.locale)
      : `${
          t.locale === "he"
            ? (agorot / 100).toFixed(2)
            : (agorot / 100).toLocaleString(t.intl, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
        } ${currency}`;
  const date = (iso: string) => formatIsraelDate(iso, t.locale);

  return (
    <div className="min-h-dvh bg-[var(--sunken)] py-8 print:bg-white print:py-0" dir={t.dir}>
      <div className="mx-auto mb-4 flex max-w-[48rem] flex-wrap items-center justify-between gap-2 px-6 print:hidden">
        <ButtonLink href="/settings?tab=billing" variant="ghost" size="sm">
          {t("plat.invoice.backToBilling")}
        </ButtonLink>
        <Button size="sm" onClick={() => window.print()}>
          {t("plat.invoice.print")}
        </Button>
      </div>

      <main
        id="main"
        className="mx-auto max-w-[48rem] bg-white px-10 py-10 text-[#0f172a] shadow-sm print:max-w-none print:px-0 print:py-0 print:shadow-none"
      >
        <header className="flex flex-wrap items-start justify-between gap-6 border-b border-[#cbd5e1] pb-6">
          <div>
            <h1 className="text-[1.5rem] font-bold">{title}</h1>
            <p className="mt-1 text-[0.9375rem]">
              {t.rich("plat.invoice.number", { number: <bdi dir="ltr">{doc.number}</bdi> })}
              {credit && doc.related_number ? (
                <>
                  {" "}
                  · {t.rich("plat.invoice.relatedTo", { number: <bdi dir="ltr">{doc.related_number}</bdi> })}
                </>
              ) : null}
            </p>
            <p className="mt-0.5 text-[0.875rem] text-[#475569]">
              {t.rich("plat.invoice.date", { date: <bdi>{date(doc.issued_at)}</bdi> })}
            </p>
            <p className="mt-0.5 text-[0.8125rem] font-semibold text-[#475569]">{t("plat.invoice.original")}</p>
          </div>
          <PartyBlock label={t("plat.invoice.supplier")} party={doc.supplier} taxLabel={t("plat.invoice.supplierTax")} />
        </header>

        <section className="mt-6" aria-labelledby="customer-title">
          <h2 id="customer-title" className="text-[0.8125rem] font-semibold text-[#475569]">
            {t("plat.invoice.billTo")}
          </h2>
          <PartyBlock party={doc.customer} taxLabel={t("plat.invoice.customerTax")} />
        </section>

        <div className="mt-8 overflow-x-auto">
          <table className="w-full border-collapse text-[0.875rem]">
            <caption className="sr-only">{t("plat.invoice.caption")}</caption>
            <thead>
              <tr className="border-b border-[#cbd5e1] text-start">
                <th scope="col" className="py-2 text-start font-semibold">
                  {t("plat.invoice.colDescription")}
                </th>
                <th scope="col" className="py-2 text-end font-semibold">
                  {t("plat.invoice.colNet")}
                </th>
                <th scope="col" className="py-2 text-end font-semibold">
                  {t.rich("plat.invoice.colVat", { rate: <bdi>{doc.vat_rate}%</bdi> })}
                </th>
                <th scope="col" className="py-2 text-end font-semibold">
                  {t("plat.invoice.colTotal")}
                </th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-[#e2e8f0]">
                <td className="py-3">{doc.description}</td>
                <td className="py-3 text-end">
                  <bdi>{money(doc.net_agorot)}</bdi>
                </td>
                <td className="py-3 text-end">
                  <bdi>{money(doc.vat_agorot)}</bdi>
                </td>
                <td className="py-3 text-end">
                  <bdi>{money(doc.gross_agorot)}</bdi>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <dl className="ms-auto mt-6 w-full max-w-[18rem] space-y-1.5 text-[0.9375rem]">
          <div className="flex justify-between gap-4">
            <dt>{t("plat.invoice.net")}</dt>
            <dd>
              <bdi>{money(doc.net_agorot)}</bdi>
            </dd>
          </div>
          <div className="flex justify-between gap-4">
            <dt>{t.rich("plat.invoice.vatRate", { rate: <bdi>{doc.vat_rate}%</bdi> })}</dt>
            <dd>
              <bdi>{money(doc.vat_agorot)}</bdi>
            </dd>
          </div>
          <div className="flex justify-between gap-4 border-t border-[#0f172a] pt-1.5 text-[1.0625rem] font-bold">
            <dt>{t(credit ? "plat.invoice.totalCredit" : "plat.invoice.totalPaid")}</dt>
            <dd>
              <bdi>{money(doc.gross_agorot)}</bdi>
            </dd>
          </div>
        </dl>

        <section className="mt-8 border-t border-[#e2e8f0] pt-4 text-[0.8125rem] text-[#475569]">
          <p>
            {t.rich("plat.invoice.paidVia", {
              how: t(credit ? "plat.invoice.paidCredit" : "plat.invoice.paidCard"),
              date: <bdi>{date(doc.paid_at)}</bdi>,
              ref: doc.psp_payment_ref
                ? t.rich("plat.invoice.reference", { ref: <bdi dir="ltr">{doc.psp_payment_ref}</bdi> })
                : null,
            })}
          </p>
          <p className="mt-1">{t("plat.invoice.computerised")}</p>
        </section>
      </main>
    </div>
  );
}

function PartyBlock({ label, party, taxLabel }: { label?: string; party: Party; taxLabel: string }) {
  return (
    <address className="mt-1 text-[0.875rem] not-italic leading-6">
      {label ? <span className="block text-[0.8125rem] font-semibold text-[#475569]">{label}</span> : null}
      <span className="block font-semibold">
        <bdi>{party.name}</bdi>
      </span>
      {party.tax_id ? (
        <span className="block">
          {taxLabel}: <bdi dir="ltr">{party.tax_id}</bdi>
        </span>
      ) : null}
      {party.address ? (
        <span className="block">
          <bdi>{party.address}</bdi>
        </span>
      ) : null}
      {party.email ? (
        <span className="block">
          <bdi dir="ltr">{party.email}</bdi>
        </span>
      ) : null}
    </address>
  );
}
