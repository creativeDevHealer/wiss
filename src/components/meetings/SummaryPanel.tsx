"use client";

import { Fragment, useState, type ReactNode } from "react";
import { CircleCheck, CircleHelp, ClipboardText, Lightbulb, ListChecks, Pencil, Plus, RotateCw, TriangleAlert } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { Pill } from "@/components/ui/primitives";
import { Spinner } from "@/components/ui/Spinner";
import { formatDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { ApiError, api, useStore } from "@/lib/store";
import {
  lengthLabel,
  orderedSections,
  runErrorLabel,
  sectionLabel,
  templateLabel,
  toSummary,
  type Block,
  type WireSummary,
  type Workspace,
  type WsSummary,
  type WsParticipant,
  type WsAction,
  type WsUtterance,
} from "./detail";
import { PanelEmpty } from "./PanelEmpty";
import { summaryMentions } from "./summaryPeople";
import { summaryTextLines, summaryTopicGroups, summaryTimestamp } from "@/lib/summaryText";
import { HUES, SECTION_HUES, type Hue } from "./hues";

/**
 * The summary. FR-SUM-001–007, §10.5.
 *
 * Every line is traceable (FR-SUM-002): pressing it scrolls the transcript to
 * the first line it cites, and each citation has its own chip. The overview is
 * cited too. A template's own sections render under their headings.
 *
 * Versions (§10.5): an edited or adopted version is the one shown, sent and
 * exported; a regeneration after an edit is offered alongside it, never
 * swapped in. The history lists every version, any of which can be viewed and
 * adopted. A transcript edit flags the summary stale, and the banner offers
 * the regeneration.
 */

function Line({ block, onCite, renderText }: { block: Block; onCite: (uid: string) => void; renderText: (text: string) => ReactNode }) {
  const t = useT();
  const first = block.citations[0];
  return (
    <li className="text-[0.875rem] leading-6 text-[var(--ink-2)]">
      <button
        type="button"
        onClick={() => first && onCite(first)}
        disabled={!first}
        className="rounded text-start transition enabled:hover:bg-[var(--sunken)] enabled:hover:text-[var(--ink)]"
        title={first ? t("mtg.summary.jumpToMoment") : undefined}
      >
        {block.person ? <strong className="font-bold text-[var(--ink)]">{renderText(block.person)}: </strong> : null}
        <span className="space-y-2">
          {summaryTextLines(block.text).map((line, i) => (
            <span key={i} dir={t.dir} className="block">
              {line.label ? <strong className="font-bold text-[var(--ink)]">{renderText(line.label)}: </strong> : null}
              {renderText(line.body)}
            </span>
          ))}
        </span>
      </button>{" "}
      {block.citations.map((c, i) => (
        <button
          key={`${c}-${i}`}
          type="button"
          onClick={() => onCite(c)}
          aria-label={t("mtg.summary.sourceLabel", { n: i + 1 })}
          className="mx-0.5 rounded bg-[var(--tint-brand)] px-1.5 py-0.5 text-[0.6875rem] font-bold text-[var(--accent-brand-strong)] transition hover:bg-[var(--tint-brand-strong)]"
        >
          {t.rich("mtg.summary.sourceChip", { n: <bdi>{i + 1}</bdi> })}
        </button>
      ))}
    </li>
  );
}

/** A summary part's heading: its own accent hue on an icon badge, and on its bullets. */
function Section({ label, items, onCite, renderText, hue, icon }: { label: string; items: Block[]; onCite: (uid: string) => void; renderText: (text: string) => ReactNode; hue: Hue; icon: ReactNode }) {
  if (!items.length) return null;
  return (
    <section>
      <h3 className="mb-3 flex items-center gap-2 text-[0.875rem] font-bold text-[var(--ink)]">
        <span aria-hidden className={`grid size-6 shrink-0 place-items-center rounded-lg ${HUES[hue].soft} ${HUES[hue].ink}`}>{icon}</span>
        {label}
      </h3>
      <ul className={`list-disc space-y-3 ps-4 ${HUES[hue].marker}`}>
        {items.map((b, i) => (
          <Line key={i} block={b} onCite={onCite} renderText={renderText} />
        ))}
      </ul>
    </section>
  );
}

function TopicNotes({ blocks, onCite, renderText, utterances }: {
  blocks: Block[]; onCite: (uid: string) => void; renderText: (text: string) => ReactNode;
  utterances: readonly WsUtterance[];
}) {
  const t = useT();
  const { groups, legacy } = summaryTopicGroups(blocks);
  const times = new Map(utterances.map(u => [u.id, u.startMs]));
  return <>
    {groups.map(([category, items]) => <section key={category} dir={t.locale === "he" ? "rtl" : "ltr"} className="space-y-5">
      <h3 dir={t.dir} className="text-lg font-bold text-[var(--ink)]">{renderText(category)}</h3>
      {items.map(({ block, topic }, index) => <div key={index} className="space-y-2">
        <h4 className="flex flex-wrap items-baseline gap-x-2 text-[0.9375rem] font-semibold text-[var(--ink)]">
          {renderText(topic.title)}
          {block.citations.slice(0, 1).map((id, i) => <button key={`${id}-${i}`} type="button" onClick={() => onCite(id)}
            title={t("mtg.summary.jumpToMoment")} aria-label={t("mtg.summary.sourceLabel", { n: i + 1 })}
            className="rounded text-xs font-medium text-[var(--accent-brand-strong)] hover:underline focus-visible:outline-2">
            <bdi>({times.has(id) ? summaryTimestamp(times.get(id)!) : i + 1})</bdi>
          </button>)}
        </h4>
        <ul className="list-disc space-y-1.5 ps-5 text-[0.875rem] leading-6 text-[var(--ink-2)] marker:text-[var(--muted)]">
          {topic.bullets.map((text, i) => <li key={i}>{renderText(text)}</li>)}
        </ul>
      </div>)}
    </section>)}
    <Section label={t("mtg.parts.keyPoints")} items={legacy} onCite={onCite} renderText={renderText} hue="blue" icon={<Lightbulb size={15} />} />
  </>;
}

function ActionRecap({ actions, participants, utterances, onCite }: {
  actions: readonly WsAction[]; participants: readonly WsParticipant[]; utterances: readonly WsUtterance[];
  onCite: (uid: string) => void;
}) {
  const t = useT();
  const groups = new Map<string | null, WsAction[]>();
  for (const action of actions) {
    if (action.status === "dismissed") continue;
    const owner = participants.some(p => p.id === action.ownerParticipantId) ? action.ownerParticipantId : null;
    groups.set(owner, [...(groups.get(owner) ?? []), action]);
  }
  const times = new Map(utterances.map(u => [u.id, u.startMs]));
  if (!groups.size) return null;
  return <section dir={t.locale === "he" ? "rtl" : "ltr"} className="space-y-5 border-t border-[var(--line)] pt-6">
    <h3 className="text-lg font-bold text-[var(--ink)]">{t.locale === "he" ? "משימות לביצוע" : "Action items"}</h3>
    {[...groups.entries()].sort(([a], [b]) => a === null ? 1 : b === null ? -1 : 0).map(([owner, items]) => <div key={owner ?? "unassigned"} className="space-y-2">
      <h4 dir={t.dir} className="text-[0.9375rem] font-semibold text-[var(--ink)]">{participants.find(p => p.id === owner)?.displayName ?? (t.locale === "he" ? "ללא אחראי מאומת" : "Owner unconfirmed")}</h4>
      <ul className="list-disc space-y-2 ps-5 text-[0.875rem] leading-6 text-[var(--ink-2)]">
        {items.map(action => <li key={action.id}>
          <span className={action.status === "done" ? "line-through opacity-60" : undefined}>{action.text}</span>
          {action.sourceUtteranceId && times.has(action.sourceUtteranceId) ? <> <button type="button"
            onClick={() => onCite(action.sourceUtteranceId!)} title={t("mtg.summary.jumpToMoment")}
            className="rounded text-xs text-[var(--accent-brand-strong)] hover:underline">
            <bdi>({summaryTimestamp(times.get(action.sourceUtteranceId)!)})</bdi>
          </button></> : null}
        </li>)}
      </ul>
    </div>)}
  </section>;
}

export function SummaryBody({ summary, onCite, participants = [], viewerUserId = null, utterances = [], actions = [] }: {
  summary: WsSummary;
  onCite: (uid: string) => void;
  participants?: readonly WsParticipant[];
  viewerUserId?: string | null;
  utterances?: readonly WsUtterance[];
  actions?: readonly WsAction[];
}) {
  const t = useT();
  const renderText = (text: string) => summaryMentions(text, participants, viewerUserId).map((part, i) => (
    <Fragment key={i}>
      {part.text}
      {part.self ? <> <bdi className="text-[var(--muted)]">{t("mtg.transcript.you")}</bdi></> : null}
    </Fragment>
  ));
  return (
    <div className="space-y-7">
      <section>
        <h3 className="mb-3 flex items-center gap-2 text-[0.875rem] font-bold text-[var(--ink)]">
          <span aria-hidden className={`grid size-6 shrink-0 place-items-center rounded-lg ${HUES.blue.soft} ${HUES.blue.ink}`}><ClipboardText size={15} /></span>
          {t("mtg.parts.overview")}
        </h3>
        <ul>
          <Line block={summary.overview} onCite={onCite} renderText={renderText} />
        </ul>
      </section>
      <TopicNotes blocks={summary.keyPoints} onCite={onCite} renderText={renderText} utterances={utterances} />
      <Section label={t("mtg.parts.decisions")} items={summary.decisions} onCite={onCite} renderText={renderText} hue="teal" icon={<CircleCheck size={15} />} />
      <Section label={t("mtg.parts.openQuestions")} items={summary.openQuestions} onCite={onCite} renderText={renderText} hue="pink" icon={<CircleHelp size={15} />} />
      {orderedSections(summary.template, summary.sections).map(([key, items], i) => (
        <Section key={key} label={sectionLabel(key, t.locale)} items={items} onCite={onCite} renderText={renderText}
          hue={SECTION_HUES[i % SECTION_HUES.length]} icon={<ListChecks size={15} />} />
      ))}
      <ActionRecap actions={actions} participants={participants} utterances={utterances} onCite={onCite} />
    </div>
  );
}

function Notice({
  tone,
  children,
  action,
}: {
  tone: "brand" | "warn" | "danger";
  children: React.ReactNode;
  action?: React.ReactNode;
}) {
  const tones = {
    brand: "border-[var(--color-brand-200)] bg-[var(--tint-brand)]",
    warn: "border-[color-mix(in_oklab,var(--color-warn)_35%,transparent)] bg-[var(--color-warn-soft)]",
    danger: "border-[color-mix(in_oklab,var(--color-danger)_35%,transparent)] bg-[var(--color-danger-soft)]",
  };
  return (
    <div role="status" className={`mb-4 rounded-xl border px-3.5 py-2.5 text-[0.8125rem] leading-5 text-[var(--ink-2)] ${tones[tone]}`}>
      <div>{children}</div>
      {action ? <div className="mt-2 flex flex-wrap gap-2">{action}</div> : null}
    </div>
  );
}

type EditKey = "keyPoints" | "decisions" | "openQuestions";

export function SummaryPanel({
  ws,
  onCite,
  onRegenerate,
  onReload,
  onSaved,
  onError,
}: {
  ws: Workspace;
  onCite: (uid: string) => void;
  onRegenerate: () => void;
  onReload: () => void;
  onSaved: (summary: WsSummary) => void;
  onError: (message: string) => void;
}) {
  const t = useT();
  const { user, signedIn } = useStore();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<WsSummary | null>(null);
  const [saving, setSaving] = useState(false);
  const [viewing, setViewing] = useState<WsSummary | null>(null);
  const [loadingVersion, setLoadingVersion] = useState<string | null>(null);
  const [adopting, setAdopting] = useState(false);

  const s = ws.summary;
  const run = ws.run;
  const running = run && (run.status === "queued" || run.status === "running") && !run.stalled;
  const runFailed =
    run?.status === "failed" && (!s || !run.finished_at || new Date(run.finished_at) > new Date(s.generatedAt));
  const latest = ws.versions[0];
  const primary = ws.versions.find((v) => v.is_primary);
  const newerOffered = latest && primary && latest.id !== primary.id ? latest : null;

  async function openVersion(id: string) {
    if (s && id === s.id) return setViewing(null);
    setLoadingVersion(id);
    try {
      setViewing(toSummary(await api<WireSummary>(`/summaries/${id}`)));
    } catch {
      onError(t("mtg.summary.versionLoadFailed"));
    } finally {
      setLoadingVersion(null);
    }
  }

  async function adopt(id: string) {
    setAdopting(true);
    try {
      await api(`/summaries/${id}/adopt`, { method: "POST", json: {} });
      setViewing(null);
      onReload();
    } catch (err) {
      onError(
        err instanceof ApiError && err.status === 403 ? t("mtg.summary.adoptForbidden") : t("mtg.summary.adoptFailed"),
      );
    } finally {
      setAdopting(false);
    }
  }

  async function save() {
    if (!draft) return;
    const clean = (list: Block[]) => list.map((b) => ({ ...b, text: b.text.trim() })).filter((b) => b.text);
    if (!draft.overview.text.trim()) return onError(t("mtg.summary.overviewEmpty"));
    setSaving(true);
    try {
      const row = await api<WireSummary>(`/summaries/${draft.id}`, {
        method: "PATCH",
        json: {
          overview: draft.overview.text.trim(),
          key_points: clean(draft.keyPoints),
          decisions: clean(draft.decisions),
          open_questions: clean(draft.openQuestions),
          sections: Object.fromEntries(Object.entries(draft.sections).map(([k, v]) => [k, clean(v)])),
        },
      });
      onSaved(toSummary(row));
      setEditing(false);
      onReload();
    } catch {
      onError(t("mtg.summary.saveFailed"));
    } finally {
      setSaving(false);
    }
  }

  const retryButton = ws.canWrite ? (
    <Button size="sm" variant="secondary" icon={<RotateCw size={13} />} onClick={onRegenerate}>
      {t("mtg.summary.tryAgain")}
    </Button>
  ) : null;

  const tooShort = run?.error_code === "too_short";

  const banners = (
    <>
      {running ? (
        <Notice tone="brand">
          <span className="inline-flex items-center gap-2">
            <Spinner size={13} />
            {t("mtg.summary.creating", {
              template: templateLabel(run!.template, t.locale),
              length: lengthLabel(run!.length, t.locale),
            })}
          </span>
          {s ? <span className="block text-[var(--muted)]">{t("mtg.summary.currentStays")}</span> : null}
        </Notice>
      ) : null}
      {run?.stalled ? (
        <Notice tone="warn" action={retryButton}>
          {t("mtg.summary.stalled")}
        </Notice>
      ) : null}
      {runFailed && !running ? (
        // Too short to summarise is a fact about the meeting, not a failure to
        // retry: running it again reaches the same answer.
        <Notice tone={tooShort ? "warn" : "danger"} action={tooShort ? null : retryButton}>
          {runErrorLabel(run!.error_code, t.locale) ?? t("mtg.summary.failed")}
          {s ? t("mtg.summary.previousUnchanged") : ""}
        </Notice>
      ) : null}
      {ws.summaryStale && s && !running ? (
        <Notice
          tone="warn"
          action={
            ws.canWrite ? (
              <Button size="sm" variant="secondary" icon={<RotateCw size={13} />} onClick={onRegenerate}>
                {t("mtg.summary.regenerateUpdated")}
              </Button>
            ) : null
          }
        >
          <span className="inline-flex items-center gap-1.5">
            <TriangleAlert size={13} />
            {t("mtg.summary.stale")}
          </span>
          {s.editedAt || s.adoptedAt ? (
            <span className="block text-[var(--muted)]">{t("mtg.summary.chosenStays")}</span>
          ) : null}
        </Notice>
      ) : null}
      {newerOffered && !viewing ? (
        <Notice
          tone="brand"
          action={
            <>
              <Button size="sm" variant="secondary" onClick={() => void openVersion(newerOffered.id)}>
                {t("mtg.summary.showNew")}
              </Button>
              {ws.canWrite ? (
                <Button size="sm" onClick={() => void adopt(newerOffered.id)} disabled={adopting}>
                  {t("mtg.summary.useNew")}
                </Button>
              ) : null}
            </>
          }
        >
          {t.rich("mtg.summary.newerOffered", { version: <bdi>{newerOffered.version}</bdi> })}
        </Notice>
      ) : null}
    </>
  );

  // As the existing app: a grey clipboard and "no summary available", centred.
  // With a transcript to summarise, the one action that makes one sits under it.
  if (!s) {
    return (
      <div>
        {banners}
        {!running ? (
          <PanelEmpty icon={<ClipboardText size={40} />} text={t("mtg.summary.empty")}>
            {ws.utteranceCount > 0 && ws.canWrite ? (
              <Button size="sm" variant="secondary" icon={<RotateCw size={13} />} onClick={onRegenerate}>
                {t("mtg.summary.create")}
              </Button>
            ) : null}
          </PanelEmpty>
        ) : null}
      </div>
    );
  }

  // FR-SUM-006: edit in place; each block keeps its citations. An emptied
  // block is dropped; a new one starts without citations.
  if (editing && draft) {
    const lists: [EditKey, string][] = [
      ["keyPoints", t("mtg.parts.keyPoints")],
      ["decisions", t("mtg.parts.decisions")],
      ["openQuestions", t("mtg.parts.openQuestions")],
    ];
    const editList = (items: Block[], label: string, set: (next: Block[]) => void) => (
      <fieldset key={label}>
        <legend className="mb-1 text-[0.8125rem] font-bold text-[var(--muted)]">{label}</legend>
        <div className="space-y-1.5">
          {items.map((b, i) => (
            <textarea
              key={i}
              dir={t.dir}
              aria-label={`${label} ${i + 1}`}
              value={b.text}
              onChange={(e) => set(items.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))}
              className="field min-h-[2.75rem] text-[0.875rem]"
            />
          ))}
          <button
            type="button"
            onClick={() => set([...items, { text: "", citations: [] }])}
            className="inline-flex items-center gap-1 text-[0.75rem] font-medium text-[var(--accent-brand)] hover:underline"
          >
            <Plus size={12} /> {t("mtg.summary.addLine")}
          </button>
        </div>
      </fieldset>
    );
    return (
      <div className="space-y-4">
        <label className="block">
          <span className="mb-1 block text-[0.8125rem] font-bold text-[var(--muted)]">{t("mtg.parts.overview")}</span>
          <textarea
            dir={t.dir}
            value={draft.overview.text}
            onChange={(e) => setDraft({ ...draft, overview: { ...draft.overview, text: e.target.value } })}
            className="field min-h-[6rem] text-[0.875rem]"
          />
        </label>
        {lists.map(([key, label]) => editList(draft[key], label, (next) => setDraft({ ...draft, [key]: next })))}
        {orderedSections(draft.template, draft.sections).map(([key, items]) =>
          editList(items, sectionLabel(key, t.locale), (next) =>
            setDraft({ ...draft, sections: { ...draft.sections, [key]: next } }),
          ),
        )}
        <p className="text-[0.75rem] text-[var(--muted)]">{t("mtg.summary.editNote")}</p>
        <div className="flex items-center gap-2">
          <Button size="sm" disabled={saving} onClick={() => void save()}>
            {saving ? t("mtg.common.saving") : t("common.save")}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
            {t("common.cancel")}
          </Button>
        </div>
      </div>
    );
  }

  const shown = viewing ?? s;
  return (
    <div>
      {banners}
      {viewing ? (
        <Notice
          tone="brand"
          action={
            <>
              <Button size="sm" variant="secondary" onClick={() => setViewing(null)}>
                {t("mtg.summary.backToPrimary")}
              </Button>
              {ws.canWrite ? (
                <Button size="sm" onClick={() => void adopt(viewing.id)} disabled={adopting}>
                  {adopting ? t("mtg.summary.updating") : t("mtg.summary.useThis")}
                </Button>
              ) : null}
            </>
          }
        >
          {t.rich("mtg.summary.viewing", {
            version: <bdi>{viewing.version}</bdi>,
            date: formatDateTime(viewing.generatedAt, t.locale),
          })}
        </Notice>
      ) : null}

      <SummaryBody summary={shown} onCite={onCite} participants={ws.participants} viewerUserId={signedIn ? user.id : null} utterances={ws.utterances} actions={viewing ? [] : ws.actions} />

      <div className="mt-5 flex flex-wrap items-center gap-2 border-t border-[var(--line)] pt-4">
        {ws.canWrite ? (
          <>
            <Button size="sm" variant="secondary" icon={<RotateCw size={13} />} onClick={onRegenerate} disabled={!!running}>
              {t("mtg.summary.regenerate")}
            </Button>
            {!viewing ? (
              <Button
                size="sm"
                variant="ghost"
                icon={<Pencil size={13} />}
                onClick={() => {
                  setDraft(s);
                  setEditing(true);
                }}
              >
                {t("mtg.common.edit")}
              </Button>
            ) : null}
          </>
        ) : null}
        <Pill tone="neutral">{templateLabel(shown.template, t.locale)}</Pill>
        <Pill tone="neutral">{lengthLabel(shown.length, t.locale)}</Pill>
        {shown.editedAt ? <Pill tone="brand">{t("mtg.common.edited")}</Pill> : null}
      </div>

      {/* FR-SUM-004: the version history. */}
      {ws.versions.length > 1 ? (
        <label className="mt-3 flex items-center gap-2 text-[0.75rem] text-[var(--muted)]">
          {t("mtg.summary.version")}
          <select
            value={viewing?.id ?? s.id}
            onChange={(e) => void openVersion(e.target.value)}
            className="h-8 flex-1 rounded-lg border border-[var(--line-strong)] bg-[var(--surface)] px-2 text-[0.75rem] text-[var(--ink-2)]"
          >
            {ws.versions.map((v) => (
              <option key={v.id} value={v.id}>
                {`${v.version} · ${templateLabel(v.template, t.locale)} · ${lengthLabel(v.length, t.locale)} · ${formatDateTime(v.generated_at, t.locale)}${v.edited_at ? t("mtg.summary.versionEdited") : ""}${v.is_primary ? t("mtg.summary.versionPrimary") : ""}`}
              </option>
            ))}
          </select>
          {loadingVersion ? <Spinner size={12} /> : null}
        </label>
      ) : null}
    </div>
  );
}
