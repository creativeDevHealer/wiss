"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { CalendarCheck, Tag, UsersRound } from "@/components/icons";
import { SectionCard, SettingRow, Toggle } from "@/components/ui/primitives";
import { VocabularyPanel } from "@/components/capture/VocabularyPanel";
import { LANGUAGE_POLICY } from "@/lib/language-policy";
import { useT } from "@/lib/i18n/client";
import { api, useStore } from "@/lib/store";
import type { TranscriptLang } from "@/lib/types";

/**
 * Meeting defaults. FR-ASR-001/004/005, FR-CAP-042, FR-SET-002
 *
 * The language policy is stated in the one wording every surface shares
 * (FR-ASR-004), in the interface language. The speaker switch is the
 * recogniser's diarize flag. The chat announcement preference (C9) says
 * honestly when the bot provider cannot post one. The custom vocabulary lives
 * here too, gated on the plan.
 */

interface MePreferences {
  preferences?: { announce_on_join?: boolean | null } | null;
}

export function MeetingsTab() {
  const t = useT();
  const { meetingSettings, patchMeetingSettings, integrations } = useStore();
  const anyPlatform = integrations.google_calendar.connected || integrations.zoom.connected;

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
      <SectionCard icon={<UsersRound size={17} />} title={t("cap.meetingsTab.title")} subtitle={t("cap.meetingsTab.subtitle")}>
        <div className="border-t border-[var(--line)]">
          <SettingRow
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
          <SettingRow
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
          <SettingRow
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
          <SettingRow
            title={t("cap.meetingsTab.announce.title")}
            description={
              announceSupported === false ? t("cap.meetingsTab.announce.unsupported") : t("cap.meetingsTab.announce.description")
            }
            control={
              <Toggle
                label={t("cap.meetingsTab.announce.title")}
                checked={announce ?? true}
                disabled={announce === null}
                onChange={(v) => void changeAnnounce(v)}
              />
            }
          />
          {announceError ? (
            <p role="alert" className="px-6 pb-3 text-[0.8125rem] text-[var(--color-danger)]">
              {announceError}
            </p>
          ) : null}
          <SettingRow
            last
            title={t("cap.meetingsTab.language.title")}
            description={t("cap.meetingsTab.language.description")}
            control={
              <div role="radiogroup" aria-label={t("cap.meetingsTab.language.title")} className="flex gap-1.5">
                {languages.map((o) => (
                  <button
                    key={o.v}
                    type="button"
                    role="radio"
                    aria-checked={meetingSettings.language === o.v}
                    onClick={() => patchMeetingSettings({ language: o.v })}
                    className={`h-8 rounded-lg border px-3 text-[0.8125rem] font-semibold transition ${
                      meetingSettings.language === o.v
                        ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)] text-[var(--accent-brand-strong)]"
                        : "border-[var(--line-strong)] text-[var(--ink-2)] hover:border-[var(--color-brand-300)]"
                    }`}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            }
          />
          {/* FR-ASR-004: the same sentence the FAQ and the join dialog show. */}
          <p className="mx-6 mb-5 rounded-xl bg-[var(--sunken)] px-3.5 py-2.5 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
            {LANGUAGE_POLICY[t.locale]}
          </p>
        </div>
      </SectionCard>

      <SectionCard
        icon={<CalendarCheck size={17} />}
        title={t("cap.meetingsTab.autoJoin.title")}
        subtitle={t("cap.meetingsTab.autoJoin.subtitle")}
      >
        <div className="border-t border-[var(--line)] px-6 py-5">
          {/* FR-SET-002: a setting that cannot take effect says why, and links to the fix. */}
          {anyPlatform ? (
            <>
              <SettingRow
                last
                title={t("cap.meetingsTab.autoJoin.rowTitle")}
                description={t("cap.meetingsTab.autoJoin.rowDescription")}
                control={
                  <Toggle
                    label={t("cap.meetingsTab.autoJoin.title")}
                    checked={meetingSettings.joinMode === "all"}
                    onChange={(v) => patchMeetingSettings({ joinMode: v ? "all" : "none" })}
                  />
                }
              />
              <p className="mt-2 text-[0.75rem] leading-5 text-[var(--muted)]">{t("cap.meetingsTab.autoJoin.note")}</p>
            </>
          ) : (
            <div className="flex items-start gap-3 rounded-xl bg-[var(--sunken)] p-4">
              <CalendarCheck size={17} className="mt-0.5 shrink-0 text-[var(--muted)]" />
              <p className="text-[0.875rem] leading-6 text-[var(--ink-2)]">
                {t.rich("cap.meetingsTab.autoJoin.connectFirst", {
                  zoom: <bdi>Zoom</bdi>,
                  link: (
                    <Link href="/settings?tab=integrations" className="font-semibold text-[var(--accent-brand)] hover:underline">
                      {t("settings.tabs.integrations")}
                    </Link>
                  ),
                })}
              </p>
            </div>
          )}
        </div>
      </SectionCard>

      <SectionCard icon={<Tag size={17} />} title={t("cap.meetingsTab.vocab.title")} subtitle={t("cap.meetingsTab.vocab.subtitle")}>
        <div className="border-t border-[var(--line)]">
          <VocabularyPanel />
        </div>
      </SectionCard>
    </>
  );
}
