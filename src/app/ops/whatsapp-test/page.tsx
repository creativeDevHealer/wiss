import type { Metadata } from "next";
import { WhatsappTestForm } from "./WhatsappTestForm";

export const metadata: Metadata = {
  title: "WhatsApp test",
  robots: { index: false, follow: false },
};

/**
 * An operator page, reachable only by its URL: nothing links here, and it is
 * neither protected nor in the app shell, so it opens signed out. The URL is
 * not the lock — POST /api/v1/ops/whatsapp-test still wants CRON_SECRET, which
 * the operator types into the form. Without it anyone who found this page could
 * send from the business number.
 */
export default function WhatsappTestPage() {
  return (
    <main dir="ltr" className="mx-auto max-w-lg px-4 py-12">
      <h1 className="text-[1.375rem] font-bold text-[var(--ink)]">WhatsApp test</h1>
      <p className="mt-1 text-[0.875rem] text-[var(--muted)]">
        Sends the <code>meeting_summary</code> template, filled with test text, through production&apos;s WhatsApp
        credentials. Nothing is saved to any meeting.
      </p>
      <WhatsappTestForm />
    </main>
  );
}
