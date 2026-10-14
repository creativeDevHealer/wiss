import type { Metadata } from "next";
import { BakeoffReview } from "./BakeoffReview";

export const metadata: Metadata = {
  title: "Transcription bake-off",
  robots: { index: false, follow: false },
};

/**
 * An operator page, reachable only by its URL, like /ops/whatsapp-test:
 * nothing links here and it opens signed out. The URL is not the lock — every
 * read and write behind it wants CRON_SECRET, which the operator types into
 * the page and which is kept in memory only. What it shows is meeting content
 * from production storage: window audio by short-lived signed URL, and each
 * engine's text under a letter until the reveal.
 */
export default async function BakeoffReviewPage({ params }: { params: Promise<{ run: string }> }) {
  const { run } = await params;
  return (
    <main dir="ltr" className="mx-auto max-w-4xl px-4 py-12">
      <h1 className="text-[1.375rem] font-bold text-[var(--ink)]">Transcription bake-off</h1>
      <p className="mt-1 text-[0.875rem] text-[var(--muted)]">
        Listen to each window, rate every transcript 1–5 and pick the best. The engines stay hidden behind letters,
        which change from window to window, until you reveal them. Run <code>{run}</code>.
      </p>
      <BakeoffReview runId={run} />
    </main>
  );
}
