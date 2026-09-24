"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { CalendarCheck, MessageSquare, Tag, UsersRound } from "@/components/icons";
import { Toggle } from "@/components/ui/primitives";
import { VocabularyPanel } from "@/components/capture/VocabularyPanel";
import { SettingsCard, SettingsRow } from "@/components/settings/ui";
import { LANGUAGE_POLICY } from "@/lib/language-policy";
import { useT } from "@/lib/i18n/client";
import { api, useStore } from "@/lib/store";
import type { TranscriptLang } from "@/lib/types";

/**
 * Meeting defaults. FR-ASR-001/004/005, FR-CAP-042, FR-SET-002
 *
 * Drawn as the reference capture (32): the four meeting defaults, then
 * auto-join. The language policy is stated inside the language row in the one
 * wording every surface shares (FR-ASR-004), in the interface language. The
 * speaker switch is the recogniser's diarize flag. The chat announcement (C9)
 * and the custom vocabulary have no place in the reference, so they follow it
 * as their own cards; the announcement says honestly when the bot provider
 * cannot post one, and the vocabulary is gated on the plan.
 */

interface MePreferences {
  preferences?: { announce_on_join?: boolean | null } | null;
}

export function MeetingsTab() {
  const t = useT();
  const { meetingSettings, patchMeetingSettings, integrations } = useStore();
  const anyPlatform =
    integrations.google_calendar.connected || integrations.microsoft.connected || integrations.zoom.connected;

  // FR-CAP-042: announce_on_join (C9) and whether this deployment can post one.
  const [announce, setAnnounce] = useState<boolean | null>(null);
  const [announceSupported, setAnnounceSupported] = useState<boolean | null>(null);
  const [announceError, setAnnounceError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api<MePreferences>("/me")
      .then((me) => {
        if (!cancelled) setAnnounce(me.preferences?.announce_on_join ?? true);
      })
      .catch(() => {
        if (!cancelled) setAnnounce(true);
      });
    fetch("/api/v1/health", { cache: "no-store" })
      .then((r) => r.json())
      .then((h: { capabilities?: { botAnnouncements?: boolean } }) => {
        if (!cancelled) setAnnounceSupported(!!h.capabilities?.botAnnouncements);
      })
      .catch(() => {
        if (!cancelled) setAnnounceSupported(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function changeAnnounce(value: boolean) {
    const previous = announce;
    setAnnounce(value);
    setAnnounceError(null);
    try {
      await api("/preferences", { method: "PATCH", json: { announce_on_join: value } });
    } catch {
      setAnnounce(previous);
      setAnnounceError(t("cap.common.changeFailed"));
    }
  }

  const languages: { v: TranscriptLang; label: string }[] = [
    { v: "he", label: t("cap.language.he") },
    { v: "en", label: t("cap.language.en") },
  ];

  return (
    <>
      <SettingsCard icon={<UsersRound size={18} variant="Bold" />} title={t("cap.meetingsTab.title")} subtitle={t("cap.meetingsTab.subtitle")}>
        <SettingsRow
          title={t("cap.meetingsTab.autoTranscribe.title")}
          description={t("cap.meetingsTab.autoTranscribe.description")}
          control={
            <Toggle
              label={t("cap.meetingsTab.autoTranscribe.title")}
              checked={meetingSettings.autoTranscribe}
              onChange={(v) => patchMeetingSettings({ autoTranscribe: v })}
            />
          }
        />
        <SettingsRow
          title={t("cap.meetingsTab.autoSummarise.title")}
          description={t("cap.meetingsTab.autoSummarise.description")}
          control={
            <Toggle
              label={t("cap.meetingsTab.autoSummarise.title")}
              checked={meetingSettings.autoSummarise}
              onChange={(v) => patchMeetingSettings({ autoSummarise: v })}
            />
          }
        />
        <SettingsRow
          title={t("cap.meetingsTab.speakers.title")}
          description={t("cap.meetingsTab.speakers.description")}
          control={
            <Toggle
              label={t("cap.meetingsTab.speakers.title")}
              checked={meetingSettings.speakerId}
              onChange={(v) => patchMeetingSettings({ speakerId: v })}
            />
          }
        />
        {/* FR-ASR-004: the same policy sentence the FAQ and the join dialog show. */}
        <SettingsRow
          last
          title={t("cap.meetingsTab.language.title")}
          description={t("cap.meetingsTab.language.description", { policy: LANGUAGE_POLICY[t.locale] })}
          control={
            <select
              aria-label={t("cap.meetingsTab.language.title")}
              value={meetingSettings.language}
              onChange={(e) => patchMeetingSettings({ language: e.target.value as TranscriptLang })}
              className="h-9 cursor-pointer appearance-none rounded-xl border border-[var(--line-strong)] bg-[var(--surface)] px-5 text-[0.875rem] font-medium text-[var(--ink)] transition hover:border-[var(--color-brand-300)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
            >
              {languages.map((o) => (
                <option key={o.v} value={o.v}>
                  {o.label}
                </option>
              ))}
            </select>
          }
        />
      </SettingsCard>

      <SettingsCard
        icon={<CalendarCheck size={18} variant="Bold" />}
        title={t("cap.meetingsTab.autoJoin.title")}
        subtitle={t("cap.meetingsTab.autoJoin.subtitle")}
      >
        {/* FR-SET-002: a setting that cannot take effect says why, and links to the fix. */}
        {anyPlatform ? (
          <SettingsRow
            last
            title={t("cap.meetingsTab.autoJoin.rowTitle")}
            description={t("cap.meetingsTab.autoJoin.rowDescription")}
            extra={<p className="mt-1.5 text-[0.6875rem] leading-4 text-[var(--faint)]">{t("cap.meetingsTab.autoJoin.note")}</p>}
            control={
              <Toggle
                label={t("cap.meetingsTab.autoJoin.title")}
                checked={meetingSettings.joinMode === "all"}
                onChange={(v) => patchMeetingSettings({ joinMode: v ? "all" : "none" })}
              />
            }
          />
        ) : (
          <p className="flex items-start gap-2.5 pt-4 text-[0.875rem] leading-6 text-[var(--ink-2)]">
            <CalendarCheck size={16} variant="Bold" className="mt-1 shrink-0 text-[var(--faint)]" />
            <span>
              {t.rich("cap.meetingsTab.autoJoin.connectFirst", {
                zoom: <bdi>Zoom</bdi>,
                link: (
                  <Link href="/settings?tab=integrations" className="text-[var(--accent-brand)] hover:underline">
                    {t("settings.tabs.integrations")}
                  </Link>
                ),
              })}
            </span>
          </p>
        )}
      </SettingsCard>

      <SettingsCard
        icon={<MessageSquare size={18} variant="Bold" />}
        title={t("cap.meetingsTab.announce.title")}
        subtitle={
          announceSupported === false ? t("cap.meetingsTab.announce.unsupported") : t("cap.meetingsTab.announce.description")
        }
        action={
          <Toggle
            label={t("cap.meetingsTab.announce.title")}
            checked={announce ?? true}
            disabled={announce === null}
            onChange={(v) => void changeAnnounce(v)}
          />
        }
      >
        {announceError ? (
          <p role="alert" className="pt-3 text-[0.8125rem] text-[var(--color-danger)]">
            {announceError}
          </p>
        ) : null}
      </SettingsCard>

      <SettingsCard icon={<Tag size={18} variant="Bold" />} title={t("cap.meetingsTab.vocab.title")} subtitle={t("cap.meetingsTab.vocab.subtitle")}>
        {/* The panel carries its own px-6 py-5; this cancels the card's padding so it isn't doubled. */}
        <div className="-mx-6 -mb-6">
          <VocabularyPanel />
        </div>
      </SettingsCard>
    </>
  );
}
