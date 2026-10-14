"use client";

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Spinner } from "@/components/ui/Spinner";
import { Close, Globe, Link2, Lock, Share2, Users } from "@/components/icons";
import { formatDate, formatLongDateTime, formatClock } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { ApiError, api } from "@/lib/store";

/**
 * Share a meeting. FR-MTG-005
 *
 * Modelled on the share sheet people already know (Fireflies, Google Docs):
 *
 *   Share   one field for people — a teammate by name or email, from the
 *           meeting's workspace, or anyone by address — then Share. Below
 *           it, who has access: the host, the teammates, everyone else. Then
 *           the meeting's general access (only these people / the workspace /
 *           anyone with the link), what viewers can see (summary / and the
 *           transcript / and the recording), and Copy link.
 *   Embed   the iframe snippet, when the meeting is on link access.
 *
 * Every change is made at once — there is no Save — and shown before the
 * server answers; a refusal puts the dialog back as it was and says why. Only
 * the owner and the admins of the meeting's own workspace change anything
 * (the server decides, `can_edit`); everyone else who can open the meeting
 * sees the same lists, read-only.
 *
 * `preset="workspace"` is the meetings list's "Share with the team": the
 * dialog opens with that choice put first, one click away, rather than
 * silently widening access on open.
 */

export type ShareAccess = "restricted" | "workspace" | "link";
export type ViewLevel = "summary" | "transcript" | "full";

interface Person {
  share_id: string;
  user_id: string | null;
  email: string;
  name: string | null;
  teammate: boolean;
  pending: boolean;
  /** Shown before the server confirmed it. */
  optimistic?: boolean;
}

interface LinkRow {
  share_id: string;
  title: string | null;
  expires_at: string | null;
  range_start_ms: number | null;
  range_end_ms: number | null;
  clip_status: string | null;
}

interface Member {
  user_id: string;
  name: string | null;
  email: string;
}

export interface SharingState {
  session: { id: string; title: string; happened: string };
  host: { user_id: string; name: string | null; email: string | null };
  workspace_name: string;
  can_edit: boolean;
  access: ShareAccess;
  view: ViewLevel;
  app_url: string;
  link_url: string | null;
  embed_url: string | null;
  people: Person[];
  links: LinkRow[];
  members: Member[];
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const ACCESS: ShareAccess[] = ["restricted", "workspace", "link"];
const VIEWS: ViewLevel[] = ["summary", "transcript", "full"];

function problemKey(err: unknown, fallback: TKey): TKey {
  if (err instanceof ApiError) {
    if (err.status === 403) return "mtg.share.errForbidden";
    if (err.status === 429) return "mtg.share.errRateLimited";
    if (err.status === 422) return err.meta?.field === "emails" ? "mtg.share.errEmail" : "mtg.share.errInvalid";
  }
  return fallback;
}

function initials(label: string): string {
  const parts = label.replace(/@.*/, "").split(/[\s._-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase() || "?";
}

function Avatar({ label }: { label: string }) {
  return (
    <span
      aria-hidden
      className="grid size-8 shrink-0 place-items-center rounded-full bg-[var(--tint-brand)] text-[0.6875rem] font-bold text-[var(--accent-brand-strong)]"
    >
      {initials(label)}
    </span>
  );
}

export function SharingDialog({
  open,
  onClose,
  sessionId,
  sessionTitle,
  preset,
}: {
  open: boolean;
  onClose: () => void;
  sessionId: string;
  sessionTitle: string;
  preset?: "workspace";
}) {
  const t = useT();
  const ids = useId();
  const [state, setState] = useState<SharingState | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [tab, setTab] = useState<"share" | "embed">("share");
  const [draft, setDraft] = useState("");
  const [chips, setChips] = useState<string[]>([]);
  const [active, setActive] = useState(0);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [copied, setCopied] = useState<"link" | "embed" | null>(null);
  const [embedSize, setEmbedSize] = useState<"responsive" | "fixed">("responsive");
  const input = useRef<HTMLInputElement>(null);

  // Mounted for the page's life and opened by a prop: start clean on each
  // opening (the "adjust state during render" pattern MeetingActions uses).
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setState(null);
      setLoadFailed(false);
      setTab("share");
      setDraft("");
      setChips([]);
      setError(null);
      setStatus(null);
      setCopied(null);
    }
  }

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    api<SharingState>(`/sessions/${sessionId}/sharing`)
      .then((s) => !cancelled && setState(s))
      .catch(() => !cancelled && setLoadFailed(true));
    return () => {
      cancelled = true;
    };
  }, [open, sessionId]);

  // Each change bumps the generation; a reload or a reply that an
  // older generation asked for is dropped, so a slow answer never paints over
  // a change made after it was requested.
  const generation = useRef(0);
  const reload = async () => {
    const mine = ++generation.current;
    try {
      const fresh = await api<SharingState>(`/sessions/${sessionId}/sharing`);
      if (mine === generation.current) setState(fresh);
    } catch {
      // The optimistic state stays; the next change or opening refreshes it.
    }
  };

  const hostLabel = state ? (state.host.name ?? state.host.email ?? "") : "";
  const taken = useMemo(() => {
    const s = new Set<string>(chips);
    for (const p of state?.people ?? []) s.add(p.email.toLowerCase());
    if (state?.host.email) s.add(state.host.email.toLowerCase());
    return s;
  }, [chips, state]);

  const query = draft.trim().toLowerCase();
  const suggestions = useMemo(() => {
    if (!state || !query) return [];
    return state.members
      .filter((m) => !taken.has(m.email.toLowerCase()))
      .filter((m) => m.email.toLowerCase().includes(query) || (m.name ?? "").toLowerCase().includes(query))
      .slice(0, 6);
  }, [state, query, taken]);
  const typedEmail = EMAIL.test(query) && !taken.has(query) && !suggestions.some((m) => m.email.toLowerCase() === query);
  const options: { email: string; label: string; hint: string | null }[] = [
    ...suggestions.map((m) => ({ email: m.email.toLowerCase(), label: m.name ?? m.email, hint: m.name ? m.email : null })),
    ...(typedEmail ? [{ email: query, label: t("mtg.share.inviteEmail", { email: query }), hint: null }] : []),
  ];
  const listOpen = options.length > 0;

  function addChip(email: string) {
    const e = email.trim().toLowerCase();
    if (!EMAIL.test(e)) {
      setError(t("mtg.share.errEmail", { value: email.trim() }));
      return;
    }
    setError(null);
    if (!taken.has(e)) setChips((c) => [...c, e]);
    setDraft("");
    setActive(0);
    input.current?.focus();
  }

  function onKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown" && listOpen) {
      e.preventDefault();
      setActive((a) => (a + 1) % options.length);
    } else if (e.key === "ArrowUp" && listOpen) {
      e.preventDefault();
      setActive((a) => (a - 1 + options.length) % options.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (listOpen) addChip(options[Math.min(active, options.length - 1)].email);
      else if (query) addChip(query);
      else if (chips.length) void share();
    } else if ((e.key === "," || e.key === ";" || e.key === " ") && query) {
      e.preventDefault();
      addChip(query);
    } else if (e.key === "Backspace" && !draft && chips.length) {
      setChips((c) => c.slice(0, -1));
    } else if (e.key === "Escape" && draft) {
      // Clear the field first; a second Escape closes the dialog.
      e.stopPropagation();
      setDraft("");
    }
  }

  const memberByEmail = (email: string) => state?.members.find((m) => m.email.toLowerCase() === email);

  async function share() {
    if (!state) return;
    const emails = [...chips, ...(query && EMAIL.test(query) && !taken.has(query) ? [query] : [])];
    if (!emails.length) return;
    const optimistic: Person[] = emails.map((email) => {
      const m = memberByEmail(email);
      return {
        share_id: `pending:${email}`,
        user_id: m?.user_id ?? null,
        email,
        name: m?.name ?? null,
        teammate: !!m,
        pending: !m,
        optimistic: true,
      };
    });
    const ids = new Set(optimistic.map((p) => p.share_id));
    generation.current++;
    setState((s) => s && { ...s, people: [...s.people, ...optimistic] });
    setChips([]);
    setDraft("");
    setAdding(true);
    setError(null);
    setStatus(null);
    try {
      await api(`/sessions/${sessionId}/share`, { method: "POST", json: { mode: "person", emails } });
      await reload();
      setStatus(t("mtg.share.sharedPeople", { count: emails.length }));
    } catch (err) {
      setState((s) => s && { ...s, people: s.people.filter((p) => !ids.has(p.share_id)) });
      setChips(emails);
      setError(t(problemKey(err, "mtg.share.failed"), { value: err instanceof ApiError ? String(err.meta?.value ?? "") : "" }));
    } finally {
      setAdding(false);
    }
  }

  /** Puts a row back where it was, unless it is already there. */
  function restore<T extends { share_id: string }>(list: T[], row: T, index: number): T[] {
    if (list.some((x) => x.share_id === row.share_id)) return list;
    const at = Math.min(Math.max(index, 0), list.length);
    return [...list.slice(0, at), row, ...list.slice(at)];
  }

  async function remove(person: Person) {
    if (!state || person.optimistic) return;
    const index = state.people.findIndex((p) => p.share_id === person.share_id);
    generation.current++;
    setState((s) => s && { ...s, people: s.people.filter((p) => p.share_id !== person.share_id) });
    setError(null);
    setStatus(null);
    try {
      await api(`/shares/${person.share_id}`, { method: "DELETE" });
    } catch (err) {
      generation.current++;
      setState((s) => s && { ...s, people: restore(s.people, person, index) });
      setError(t(problemKey(err, "mtg.share.revokeFailed")));
    }
  }

  async function revokeLink(link: LinkRow) {
    if (!state) return;
    const index = state.links.findIndex((l) => l.share_id === link.share_id);
    generation.current++;
    setState((s) => s && { ...s, links: s.links.filter((l) => l.share_id !== link.share_id) });
    setError(null);
    try {
      await api(`/shares/${link.share_id}`, { method: "DELETE" });
    } catch (err) {
      generation.current++;
      setState((s) => s && { ...s, links: restore(s.links, link, index) });
      setError(t(problemKey(err, "mtg.share.revokeFailed")));
    }
  }

  async function update(change: { access?: ShareAccess; view?: ViewLevel }) {
    if (!state) return;
    const prev = { access: state.access, view: state.view, link_url: state.link_url, embed_url: state.embed_url };
    const mine = ++generation.current;
    setState(
      (s) =>
        s && {
          ...s,
          ...change,
          // Leaving link access ends the link at once; the server makes a new one on the way back.
          ...(change.access && change.access !== "link" ? { link_url: null, embed_url: null } : {}),
        },
    );
    setError(null);
    setStatus(null);
    try {
      const fresh = await api<SharingState>(`/sessions/${sessionId}/sharing`, { method: "PUT", json: change });
      if (mine === generation.current) setState(fresh);
    } catch (err) {
      setState((s) => s && { ...s, ...prev });
      setError(t(problemKey(err, "mtg.common.saveFailed")));
    }
  }

  async function copy(text: string, what: "link" | "embed") {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(what);
    } catch {
      setCopied(null);
    }
  }

  const title = state?.session.title || sessionTitle;
  const subtitle = state
    ? // The host's name is isolated (FSI…PDI): a Latin name in a Hebrew line must not reorder the date.
      [hostLabel ? `⁨${hostLabel}⁩` : "", state.session.happened ? formatDate(state.session.happened, t.locale) : ""]
        .filter(Boolean)
        .join(" · ")
    : undefined;
  const linkUrl = state ? (state.access === "link" && state.link_url ? state.link_url : state.app_url) : "";
  const teammates = state?.people.filter((p) => p.teammate) ?? [];
  const others = state?.people.filter((p) => !p.teammate) ?? [];
  const embedCode =
    state?.embed_url
      ? embedSize === "responsive"
        ? `<iframe src="${state.embed_url}" title="${title.replace(/"/g, "&quot;")}" width="100%" height="640" style="border:0;border-radius:12px" allow="fullscreen"></iframe>`
        : `<iframe src="${state.embed_url}" title="${title.replace(/"/g, "&quot;")}" width="640" height="480" style="border:0;border-radius:12px" allow="fullscreen"></iframe>`
      : "";

  const personRow = (p: Person, badge?: string) => (
    <li key={p.share_id} className="flex items-center gap-3 py-1.5" data-testid="share-person">
      <Avatar label={p.name ?? p.email} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[0.875rem] font-medium text-[var(--ink)]">
          <bdi>{p.name ?? p.email}</bdi>
        </div>
        <div className="truncate text-[0.75rem] text-[var(--muted)]">
          {p.name ? <bdi dir="ltr">{p.email}</bdi> : null}
          {p.name && (p.pending || p.optimistic) ? " · " : null}
          {p.optimistic ? t("mtg.share.adding") : p.pending ? t("mtg.share.pendingAccount") : null}
        </div>
      </div>
      {badge ? (
        <span className="shrink-0 rounded-full bg-[var(--sunken)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--muted)]">
          {badge}
        </span>
      ) : p.optimistic ? (
        <Spinner size={14} />
      ) : state?.can_edit ? (
        <button
          type="button"
          onClick={() => void remove(p)}
          aria-label={t("mtg.share.removePerson", { name: p.name ?? p.email })}
          className="grid size-8 shrink-0 place-items-center rounded-lg text-[var(--muted)] transition hover:bg-[var(--color-danger-soft)] hover:text-[var(--color-danger)]"
        >
          <Close size={14} />
        </button>
      ) : null}
    </li>
  );

  const accessIcon = (a: ShareAccess) =>
    a === "restricted" ? <Lock size={16} /> : a === "workspace" ? <Users size={16} /> : <Globe size={16} />;
  const accessLabel = (a: ShareAccess) =>
    a === "workspace"
      ? t("mtg.share.accessWorkspace", { workspace: state?.workspace_name || t("mtg.share.yourWorkspace") })
      : t(a === "restricted" ? "mtg.share.accessRestricted" : "mtg.share.accessLink");
  const accessHint = (a: ShareAccess) =>
    a === "workspace"
      ? t("mtg.share.accessWorkspaceHint", { workspace: state?.workspace_name || t("mtg.share.yourWorkspace") })
      : t(a === "restricted" ? "mtg.share.accessRestrictedHint" : "mtg.share.accessLinkHint");

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      subtitle={subtitle}
      width="lg"
      icon={<Share2 size={18} />}
      footer={
        state && tab === "share" ? (
          <div className="flex w-full flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2">
              <Button variant="secondary" icon={<Link2 size={16} />} onClick={() => void copy(linkUrl, "link")}>
                {copied === "link" ? t("mtg.share.linkCopied") : t("mtg.share.copyLink")}
              </Button>
              <span className="text-[0.75rem] text-[var(--muted)]">
                {state.access === "link" && state.link_url ? t("mtg.share.copyHintLink") : t("mtg.share.copyHintApp")}
              </span>
            </div>
            <Button onClick={onClose}>{t("mtg.share.done")}</Button>
          </div>
        ) : (
          <div className="flex w-full justify-end">
            <Button onClick={onClose}>{t("mtg.share.done")}</Button>
          </div>
        )
      }
    >
      <div role="tablist" aria-label={t("mtg.share.tabs")} className="-mt-1 mb-4 flex gap-1 shadow-[inset_0_-1px_0_var(--line)]">
        {(["share", "embed"] as const).map((v) => (
          <button
            key={v}
            id={`${ids}-tab-${v}`}
            type="button"
            role="tab"
            aria-selected={tab === v}
            aria-controls={`${ids}-panel-${v}`}
            onClick={() => setTab(v)}
            className={`border-b-2 px-3 py-2 text-[0.875rem] font-medium transition-colors ${
              tab === v
                ? "border-[var(--accent-brand)] text-[var(--accent-brand-strong)]"
                : "border-transparent text-[var(--muted)] hover:text-[var(--ink)]"
            }`}
          >
            {t(v === "share" ? "mtg.share.tabShare" : "mtg.share.tabEmbed")}
          </button>
        ))}
      </div>

      {!state ? (
        <div className="grid min-h-40 place-items-center">
          {loadFailed ? (
            <p role="alert" className="text-[0.8125rem] text-[var(--color-danger)]">
              {t("mtg.share.errLoad")}
            </p>
          ) : (
            <Spinner label={t("mtg.common.loading")} />
          )}
        </div>
      ) : tab === "share" ? (
        <div id={`${ids}-panel-share`} role="tabpanel" aria-labelledby={`${ids}-tab-share`} className="space-y-5">
          {state.can_edit ? (
            <div>
              <div className="flex items-start gap-2">
                <div className="relative min-w-0 flex-1">
                  <div
                    className="field flex min-h-10 flex-wrap items-center gap-1.5 py-1.5"
                    onClick={() => input.current?.focus()}
                  >
                    {chips.map((c) => (
                      <span
                        key={c}
                        className="inline-flex max-w-full items-center gap-1 rounded-full bg-[var(--tint-brand)] py-0.5 ps-2.5 pe-1 text-[0.75rem] text-[var(--accent-brand-strong)]"
                      >
                        <bdi dir="ltr" className="truncate">
                          {memberByEmail(c)?.name ?? c}
                        </bdi>
                        <button
                          type="button"
                          aria-label={t("mtg.share.removeChip", { email: c })}
                          onClick={(e) => {
                            e.stopPropagation();
                            setChips((all) => all.filter((x) => x !== c));
                          }}
                          className="grid size-4 place-items-center rounded-full hover:bg-[var(--tint-brand-strong)]"
                        >
                          <Close size={10} />
                        </button>
                      </span>
                    ))}
                    <input
                      ref={input}
                      value={draft}
                      onChange={(e) => {
                        setDraft(e.target.value);
                        setActive(0);
                      }}
                      onKeyDown={onKey}
                      onBlur={() => {
                        if (query && EMAIL.test(query)) addChip(query);
                      }}
                      role="combobox"
                      aria-expanded={listOpen}
                      aria-controls={`${ids}-options`}
                      aria-activedescendant={listOpen ? `${ids}-opt-${active}` : undefined}
                      aria-autocomplete="list"
                      aria-label={t("mtg.share.searchLabel")}
                      placeholder={chips.length ? "" : t("mtg.share.searchPlaceholder")}
                      autoComplete="off"
                      className="min-w-32 flex-1 bg-transparent text-[0.875rem] outline-none placeholder:text-[var(--faint)]"
                    />
                  </div>
                  {listOpen ? (
                    <ul
                      id={`${ids}-options`}
                      role="listbox"
                      className="absolute inset-x-0 top-full z-10 mt-1 overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--surface)] py-1 shadow-[var(--shadow-pop)]"
                    >
                      {options.map((o, i) => (
                        <li
                          key={o.email}
                          id={`${ids}-opt-${i}`}
                          role="option"
                          aria-selected={i === active}
                          onMouseDown={(e) => {
                            // Before the field's blur turns the half-typed text into a chip.
                            e.preventDefault();
                            addChip(o.email);
                          }}
                          onMouseEnter={() => setActive(i)}
                          className={`flex cursor-pointer items-center gap-2.5 px-3 py-2 text-[0.8125rem] ${
                            i === active ? "bg-[var(--sunken)]" : ""
                          }`}
                        >
                          <Avatar label={o.label} />
                          <span className="min-w-0">
                            <span className="block truncate text-[var(--ink)]">
                              <bdi>{o.label}</bdi>
                            </span>
                            {o.hint ? (
                              <span className="block truncate text-[0.75rem] text-[var(--muted)]">
                                <bdi dir="ltr">{o.hint}</bdi>
                              </span>
                            ) : null}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
                <Button
                  onClick={() => void share()}
                  disabled={adding || (!chips.length && !(query && EMAIL.test(query)))}
                >
                  {adding ? t("mtg.share.adding") : t("mtg.common.share")}
                </Button>
              </div>
              <p className="mt-1.5 text-[0.75rem] text-[var(--muted)]">{t("mtg.share.inviteHint")}</p>
            </div>
          ) : (
            <p className="rounded-xl bg-[var(--sunken)] px-3 py-2 text-[0.8125rem] text-[var(--ink-2)]">
              {t("mtg.share.readOnly")}
            </p>
          )}

          {preset === "workspace" && state.can_edit && state.access === "restricted" ? (
            <div className="flex flex-wrap items-center gap-3 rounded-xl border border-[var(--color-brand-200)] bg-[var(--tint-brand)] px-3 py-2.5">
              <Users size={16} className="shrink-0 text-[var(--accent-brand)]" />
              <p className="min-w-0 flex-1 text-[0.8125rem] text-[var(--ink-2)]">
                {t("mtg.share.teamPreset", { workspace: state.workspace_name || t("mtg.share.yourWorkspace") })}
              </p>
              <Button size="sm" onClick={() => void update({ access: "workspace" })}>
                {t("mtg.row.shareTeam")}
              </Button>
            </div>
          ) : null}

          {error ? (
            <p role="alert" className="text-[0.8125rem] text-[var(--color-danger)]">
              {error}
            </p>
          ) : status ? (
            <p role="status" className="text-[0.8125rem] text-[var(--color-ok)]">
              {status}
            </p>
          ) : null}

          <section aria-labelledby={`${ids}-team`}>
            <h3 id={`${ids}-team`} className="mb-1 text-[0.8125rem] font-bold text-[var(--muted)]">
              {t("mtg.share.teammates")}
            </h3>
            <ul>
              {personRow(
                {
                  share_id: "host",
                  user_id: state.host.user_id,
                  email: state.host.email ?? "",
                  name: state.host.name,
                  teammate: true,
                  pending: false,
                },
                t("mtg.share.host"),
              )}
              {teammates.map((p) => personRow(p))}
            </ul>
            {state.access !== "restricted" ? (
              <p className="mt-1 flex items-center gap-1.5 text-[0.75rem] text-[var(--muted)]">
                <Users size={13} />
                {t("mtg.share.workspaceHasAccess", { workspace: state.workspace_name || t("mtg.share.yourWorkspace") })}
              </p>
            ) : null}
          </section>

          {others.length ? (
            <section aria-labelledby={`${ids}-others`}>
              <h3 id={`${ids}-others`} className="mb-1 text-[0.8125rem] font-bold text-[var(--muted)]">
                {t("mtg.share.others")}
              </h3>
              <ul>{others.map((p) => personRow(p))}</ul>
            </section>
          ) : null}

          <section aria-labelledby={`${ids}-general`} className="border-t border-[var(--line)] pt-4">
            <h3 id={`${ids}-general`} className="mb-2 text-[0.8125rem] font-bold text-[var(--muted)]">
              {t("mtg.share.generalAccess")}
            </h3>
            <div className="flex items-start gap-3">
              <span className="grid size-8 shrink-0 place-items-center rounded-full bg-[var(--sunken)] text-[var(--ink-2)]">
                {accessIcon(state.access)}
              </span>
              <div className="min-w-0 flex-1">
                {state.can_edit ? (
                  <select
                    value={state.access}
                    onChange={(e) => void update({ access: e.target.value as ShareAccess })}
                    aria-label={t("mtg.share.generalAccess")}
                    aria-describedby={`${ids}-access-hint`}
                    className="field h-10 max-w-full cursor-pointer py-0 text-[0.875rem] font-medium"
                  >
                    {ACCESS.map((a) => (
                      <option key={a} value={a}>
                        {accessLabel(a)}
                      </option>
                    ))}
                  </select>
                ) : (
                  <p className="text-[0.875rem] font-medium text-[var(--ink)]">{accessLabel(state.access)}</p>
                )}
                <p id={`${ids}-access-hint`} className="mt-1 text-[0.75rem] text-[var(--muted)]">
                  {accessHint(state.access)}
                </p>
              </div>
            </div>
          </section>

          <section aria-labelledby={`${ids}-view`}>
            <h3 id={`${ids}-view`} className="mb-2 text-[0.8125rem] font-bold text-[var(--muted)]">
              {t("mtg.share.viewLabel")}
            </h3>
            <div role="radiogroup" aria-labelledby={`${ids}-view`} className="grid gap-2 sm:grid-cols-3">
              {VIEWS.map((v) => (
                <button
                  key={v}
                  type="button"
                  role="radio"
                  aria-checked={state.view === v}
                  disabled={!state.can_edit}
                  onClick={() => state.view !== v && void update({ view: v })}
                  className={`rounded-xl border p-3 text-start transition disabled:cursor-default ${
                    state.view === v
                      ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)]"
                      : "border-[var(--line-strong)] enabled:hover:border-[var(--color-brand-300)]"
                  }`}
                >
                  <div className="text-[0.875rem] font-bold text-[var(--ink)]">{t(`mtg.share.view_${v}` as TKey)}</div>
                  <p className="mt-0.5 text-[0.75rem] leading-5 text-[var(--muted)]">{t(`mtg.share.view_${v}Hint` as TKey)}</p>
                </button>
              ))}
            </div>
            <p className="mt-1.5 text-[0.75rem] text-[var(--muted)]">{t("mtg.share.viewHint")}</p>
          </section>

          {state.links.length ? (
            <section aria-labelledby={`${ids}-links`} className="border-t border-[var(--line)] pt-4">
              <h3 id={`${ids}-links`} className="mb-1.5 text-[0.8125rem] font-bold text-[var(--muted)]">
                {t("mtg.share.links")}
              </h3>
              <ul className="space-y-1.5">
                {state.links.map((l) => (
                  <li key={l.share_id} className="flex items-center gap-2 text-[0.8125rem] text-[var(--ink-2)]">
                    <span className="min-w-0 flex-1 truncate">
                      {l.range_start_ms !== null && l.range_end_ms !== null ? (
                        <>
                          {t("mtg.share.clipLinkRow")}{" "}
                          <bdi dir="ltr">
                            {formatClock(l.range_start_ms)}–{formatClock(l.range_end_ms)}
                          </bdi>
                          {l.title ? (
                            <>
                              {" · "}
                              <bdi>{l.title}</bdi>
                            </>
                          ) : null}
                        </>
                      ) : (
                        t("mtg.share.publicRow")
                      )}
                      {l.expires_at ? t("mtg.share.untilRow", { date: formatLongDateTime(l.expires_at, t.locale) }) : ""}
                    </span>
                    {state.can_edit ? (
                      <button
                        type="button"
                        onClick={() => void revokeLink(l)}
                        className="shrink-0 text-[0.75rem] font-bold text-[var(--color-danger)] hover:underline"
                      >
                        {t("mtg.share.revoke")}
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      ) : (
        <div id={`${ids}-panel-embed`} role="tabpanel" aria-labelledby={`${ids}-tab-embed`} className="space-y-4">
          {state.access !== "link" || !state.embed_url ? (
            <div className="rounded-xl bg-[var(--sunken)] px-4 py-4">
              <p className="text-[0.875rem] text-[var(--ink-2)]">{t("mtg.share.embedNeedsLink")}</p>
              {state.can_edit ? (
                <Button className="mt-3" size="sm" icon={<Globe size={14} />} onClick={() => void update({ access: "link" })}>
                  {t("mtg.share.embedEnable")}
                </Button>
              ) : (
                <p className="mt-2 text-[0.75rem] text-[var(--muted)]">{t("mtg.share.readOnly")}</p>
              )}
              {error ? (
                <p role="alert" className="mt-2 text-[0.8125rem] text-[var(--color-danger)]">
                  {error}
                </p>
              ) : null}
            </div>
          ) : (
            <>
              <div role="radiogroup" aria-label={t("mtg.share.embedSize")} className="flex flex-wrap gap-1.5">
                {(["responsive", "fixed"] as const).map((s) => (
                  <button
                    key={s}
                    type="button"
                    role="radio"
                    aria-checked={embedSize === s}
                    onClick={() => {
                      setEmbedSize(s);
                      setCopied(null);
                    }}
                    className={`rounded-full border px-3 py-1 text-[0.75rem] transition ${
                      embedSize === s
                        ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)] text-[var(--accent-brand-strong)]"
                        : "border-[var(--line-strong)] text-[var(--ink-2)]"
                    }`}
                  >
                    {t(s === "responsive" ? "mtg.share.embedResponsive" : "mtg.share.embedFixed")}
                  </button>
                ))}
              </div>
              <label className="block">
                <span className="mb-1 block text-[0.8125rem] font-medium text-[var(--ink-2)]">{t("mtg.share.embedCode")}</span>
                <textarea
                  readOnly
                  value={embedCode}
                  dir="ltr"
                  rows={4}
                  onFocus={(e) => e.currentTarget.select()}
                  className="field resize-none py-2 font-mono text-[0.75rem] leading-5"
                />
              </label>
              <div className="flex flex-wrap items-center gap-3">
                <Button variant="secondary" onClick={() => void copy(embedCode, "embed")}>
                  {copied === "embed" ? t("mtg.common.copied") : t("mtg.share.embedCopy")}
                </Button>
                <span className="text-[0.75rem] text-[var(--muted)]">
                  {t("mtg.share.embedHint", { what: t(`mtg.share.view_${state.view}Hint` as TKey) })}
                </span>
              </div>
            </>
          )}
        </div>
      )}
    </Modal>
  );
}
