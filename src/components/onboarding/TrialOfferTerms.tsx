"use client";

import { formatDate } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { formatAgorot } from "@/lib/usePlans";
import { isTrialDisclosure, type TrialDisclosure } from "@/lib/trial-disclosure";

/** Price is presented on the offer page, before the card-entry dialog. */
export function TrialOfferTerms({ quote }: { quote: TrialDisclosure | null }) {
  const t = useT();
  if (!isTrialDisclosure(quote) || quote.interval !== "annual") return null;
  return (
    <div className="space-y-1.5 text-center" data-trial-offer-terms>
      <p className="text-[0.875rem] font-semibold text-[var(--ink)]">
        {t("onboarding.trial.monthlyOffer", { price: formatAgorot(quote.per_month_agorot, t.locale) ?? "" })}
      </p>
      <p className="text-[0.75rem] leading-5 text-[var(--ink-2)]">
        {t("onboarding.trial.renewalTerms", {
          total: formatAgorot(quote.first_charge_agorot, t.locale) ?? "",
          date: formatDate(quote.first_charge_at, t.locale),
        })}
      </p>
    </div>
  );
}
