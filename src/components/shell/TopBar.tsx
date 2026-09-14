"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Bell,
  CalendarCheck,
  CircleCheck,
  CircleX,
  CreditCard,
  Download,
  ListChecks,
  Mail,
  Menu,
  Mic,
  Share2,
  Tour,
  Upload,
  Video,
} from "@/components/icons";
import { Spinner } from "@/components/ui/Spinner";
import { notificationBodyText, notificationTitleText } from "@/components/delivery/copy";
import { notificationHref } from "@/components/delivery/events";
import { formatDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { api, ApiError, useStore } from "@/lib/store";

/**
 * The top bar: capture shortcuts and the notification centre. FR-NOT-001.
 *
 * The unread count is the server's, over every notification — it used to be
 * counted from the thirty rows the store happened to have loaded — and the
 * centre pages through older notifications by cursor. Notifications are
 * stored as codes and rendered here in the viewer's interface language (C22).
 */

const kindIcon: Record<string, typeof Bell> = {
  ready: CircleCheck,
  joined: Video,
  failed: CircleX,
  billing: CreditCard,
  shared: Share2,
  tasks: ListChecks,
  reminder: CalendarCheck,
  delivery: Mail,
  export: Download,
};

interface FeedRow {
  id: string;
  kind: string;
  title: string;
  body: string;
  session_id: string | null;
  read_at: string | null;
  created_at: string;
}

interface FeedPage {
  data: FeedRow[];
  next_cursor: string | null;
  unread?: number;
}

const PAGE = 15;

export function TopBar({
  onJoinLink,
  onRestartTour,
  onOpenMenu,
}: {
  onJoinLink: () => void;
  onRestartTour: () => void;
  onOpenMenu: () => void;
}) {
  const t = useT();
  const { notificationFeed, set } = useStore();
  const [open, setOpen] = useState(false);
  const [feed, setFeed] = useState<FeedRow[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [unread, setUnread] = useState(0);
  const [feedError, setFeedError] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const popRef = useRef<HTMLDivElement>(null);
  const openRef = useRef(open);
  openRef.current = open;

  const loadFirst = useCallback(async () => {
    try {
      const page = await api<FeedPage>(`/notifications?limit=${PAGE}`);
      setFeed(page.data);
      setCursor(page.next_cursor);
      setUnread(typeof page.unread === "number" ? page.unread : page.data.filter((n) => !n.read_at).length);
      setFeedError(false);
    } catch (err) {
      // Signed out is not an error for the bar; everything else is shown.
      if (!(err instanceof ApiError && err.status === 401)) setFeedError(true);
    }
  }, []);

  // On mount, then once a minute while the tab is visible and the centre closed.
  useEffect(() => {
    void loadFirst();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible" && !openRef.current) void loadFirst();
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [loadFirst]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!popRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  async function toggleOpen() {
    const next = !open;
    setOpen(next);
    if (!next) return;
    await loadFirst();
    if (unread > 0) {
      setUnread(0);
      setFeed((f) => (f ? f.map((n) => ({ ...n, read_at: n.read_at ?? new Date().toISOString() })) : f));
      set(
        "notificationFeed",
        notificationFeed.map((n) => ({ ...n, read: true })),
      );
      await api("/notifications/read", { method: "POST", json: {} }).catch(() => {});
    }
  }

  async function loadMore() {
    if (!cursor) return;
    setLoadingMore(true);
    try {
      const page = await api<FeedPage>(`/notifications?limit=${PAGE}&cursor=${encodeURIComponent(cursor)}`);
      setFeed((f) => {
        const seen = new Set((f ?? []).map((n) => n.id));
        return [...(f ?? []), ...page.data.filter((n) => !seen.has(n.id))];
      });
      setCursor(page.next_cursor);
    } catch {
      setFeedError(true);
    } finally {
      setLoadingMore(false);
    }
  }

  const badge = unread > 99 ? "99+" : String(unread);

  return (
    <div
      data-tour="capture"
      className="flex h-[3.75rem] items-center justify-between gap-3 border-b border-[var(--line)] bg-[var(--page)] px-4"
    >
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onOpenMenu}
          aria-label={t("cap.topBar.openMenu")}
          data-tour="menu"
          className="grid size-9 place-items-center rounded-lg text-[var(--ink-2)] transition hover:bg-[var(--sunken)] lg:hidden"
        >
          <Menu size={18} />
        </button>

        <CaptureButton
          href="/record"
          icon={<Mic size={15} className="text-[var(--accent-brand)]" />}
          label={t("cap.topBar.record")}
        />
        <CaptureButton
          onClick={onJoinLink}
          // The reference marks this one with a small amber dot, not a glyph. It
          // sits in the same 15px slot as its neighbours' icons, so the three
          // labels line up; the button's name is still its visible label.
          icon={
            <span aria-hidden="true" className="grid size-3.75 shrink-0 place-items-center">
              <span className="size-1.5 rounded-full bg-[var(--color-amber-cta)] ring-[3px] ring-[color-mix(in_oklab,var(--color-amber-cta)_35%,transparent)]" />
            </span>
          }
          label={t("cap.topBar.link")}
        />
        <CaptureButton
          href="/upload"
          icon={<Upload size={15} className="text-[var(--color-ok)]" />}
          label={t("cap.topBar.upload")}
        />
      </div>

      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={onRestartTour}
          aria-label={t("cap.topBar.tourAria")}
          title={t("tour.label")}
          className="grid size-9 place-items-center rounded-lg text-[var(--faint)] transition hover:bg-[var(--sunken)] hover:text-[var(--ink)]"
        >
          <Tour size={19} />
        </button>

        <div className="relative" ref={popRef}>
          <button
            type="button"
            onClick={() => void toggleOpen()}
            aria-label={unread ? t("cap.topBar.bellUnread", { n: unread }) : t("cap.topBar.bell")}
            aria-expanded={open}
            aria-haspopup="dialog"
            className="relative grid size-9 place-items-center rounded-lg text-[var(--faint)] transition hover:bg-[var(--sunken)] hover:text-[var(--ink)]"
          >
            <Bell size={19} />
            {unread ? (
              // NFR-012: white text sits on the -solid fill, which holds 4.5:1 in both themes.
              <span
                aria-hidden
                className="absolute end-1 top-1 grid min-w-[1rem] place-items-center rounded-full bg-[var(--color-danger-solid)] px-1 text-[0.625rem] font-bold text-white"
              >
                <bdi>{badge}</bdi>
              </span>
            ) : null}
          </button>

          {open ? (
            <div
              role="dialog"
              aria-label={t("cap.topBar.bell")}
              className="absolute end-0 top-11 z-40 w-80 max-w-[calc(100vw-2rem)] overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--surface)] shadow-[var(--shadow-pop)] animate-pop-in"
            >
              <div className="flex items-center justify-between border-b border-[var(--line)] px-4 py-3">
                <h2 className="text-[0.875rem] font-bold text-[var(--ink)]">{t("cap.topBar.bell")}</h2>
                <Link
                  href="/settings?tab=notifications"
                  onClick={() => setOpen(false)}
                  className="text-[0.75rem] text-[var(--accent-brand)] hover:underline"
                >
                  {t("settings.title")}
                </Link>
              </div>

              {feed === null && !feedError ? (
                <p role="status" className="flex items-center justify-center gap-2 px-4 py-8 text-[0.8125rem] text-[var(--muted)]">
                  <Spinner size={14} /> {t("cap.common.loading")}
                </p>
              ) : feedError && !feed?.length ? (
                <p role="alert" className="px-4 py-8 text-center text-[0.8125rem] text-[var(--muted)]">
                  {t("cap.topBar.loadFailed")}{" "}
                  <button type="button" className="underline" onClick={() => void loadFirst()}>
                    {t("common.retry")}
                  </button>
                </p>
              ) : !feed?.length ? (
                <p className="px-4 py-8 text-center text-[0.8125rem] text-[var(--muted)]">{t("cap.topBar.empty")}</p>
              ) : (
                <div className="max-h-96 overflow-y-auto scroll-thin">
                  <ul className="divide-y divide-[var(--line)]">
                    {feed.map((n) => {
                      const Icon = kindIcon[n.kind] ?? Bell;
                      const body = notificationBodyText(n.title, n.body, t.locale);
                      return (
                        <li key={n.id}>
                          <Link
                            href={notificationHref(n.title, n.session_id)}
                            onClick={() => setOpen(false)}
                            className={`flex gap-3 px-4 py-3 transition hover:bg-[var(--sunken)] ${n.read_at ? "" : "bg-[var(--tint-brand)]/40"}`}
                          >
                            <Icon
                              size={16}
                              className={`mt-0.5 shrink-0 ${n.kind === "failed" ? "text-[var(--color-danger)]" : "text-[var(--accent-brand)]"}`}
                            />
                            <div className="min-w-0">
                              <div className="text-[0.8125rem] font-semibold text-[var(--ink)]">
                                {notificationTitleText(n.title, t.locale)}
                              </div>
                              {body ? (
                                <p className="text-[0.75rem] leading-5 text-[var(--muted)]" dir="auto">
                                  {body}
                                </p>
                              ) : null}
                              <p className="mt-0.5 text-[0.6875rem] text-[var(--faint)]">
                                <bdi>{formatDateTime(n.created_at, t.locale)}</bdi>
                              </p>
                            </div>
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                  {cursor ? (
                    <div className="border-t border-[var(--line)] p-2 text-center">
                      <button
                        type="button"
                        onClick={() => void loadMore()}
                        disabled={loadingMore}
                        className="rounded-lg px-3 py-1.5 text-[0.75rem] text-[var(--accent-brand)] hover:bg-[var(--sunken)] disabled:opacity-60"
                      >
                        {loadingMore ? t("cap.common.loading") : t("cap.topBar.older")}
                      </button>
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function CaptureButton({
  href,
  onClick,
  icon,
  label,
}: {
  href?: string;
  onClick?: () => void;
  icon: React.ReactNode;
  label: string;
}) {
  const cls =
    "inline-flex h-8 items-center gap-2 rounded-lg border border-[var(--line-strong)] bg-[var(--surface)] px-3 text-[0.8125rem] font-medium text-[var(--ink)] transition hover:border-[var(--color-brand-300)] hover:bg-[var(--sunken)]";
  if (href)
    return (
      <Link href={href} className={cls}>
        {icon}
        {label}
      </Link>
    );
  return (
    <button type="button" onClick={onClick} className={cls}>
      {icon}
      {label}
    </button>
  );
}
