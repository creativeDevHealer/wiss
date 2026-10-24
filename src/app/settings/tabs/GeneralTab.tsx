"use client";

import Link from "next/link";
import { PhoneAuth } from "@/components/auth/PhoneAuth";
import { useCallback, useEffect, useRef, useState } from "react";
import { Globe, Moon, Pencil, Sun, ThemeSystem, User } from "@/components/icons";
import { Avatar } from "@/components/shell/NavSidebar";
import { SettingsSkeleton } from "@/components/skeletons";
import { VerifyEmailBanner } from "@/components/auth/VerifyEmailBanner";
import { Button } from "@/components/ui/Button";
import { Field, Input, Pill, Textarea } from "@/components/ui/primitives";
import { useSaveState } from "@/components/ui/SaveStatus";
import { InlineSaveStatus, PillButton, SettingsCard, SettingsRow } from "@/components/settings/ui";
import { api, ApiError, useStore } from "@/lib/store";
import { usePlans } from "@/lib/usePlans";
import { applyLocale, useT } from "@/lib/i18n/client";
import { LOCALES, LOCALE_NAME, type Locale } from "@/lib/i18n/config";

/**
 * Settings → General. §11 (spec), FR-SET-002/003/004, C4, C22.
 *
 * Everything here saves for real and says so: the picture goes to the avatars
 * bucket (≤ 2 MB, by signed upload), the professional profile autosaves to the
 * C4 columns the prompts read, the plan name comes from app.plans (usePlans),
 * and the interface language is a working switch (users.ui_locale + cookie).
 *
 * Laid out as the reference captures (30, 31): profile rows, the professional
 * profile, then appearance. The interface-language switch has no place in the
 * reference, so it is the second row of the appearance card.
 */

interface Profile {
  email: string;
  email_verified?: boolean;
  phone_verified?: boolean;
  login_phone?: string | null;
  role_tag: string | null;
  company_name: string | null;
  company_description: string | null;
  recurring_topics: string[] | null;
}

const AVATAR_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const AVATAR_MAX = 2 * 1024 * 1024;

/** The theme button steps through these, as the reference shows one button. */
const THEME_ORDER = ["light", "dark", "system"] as const;
type ThemeChoice = (typeof THEME_ORDER)[number];

interface Draft {
  role: string;
  company: string;
  description: string;
  topics: string;
}

function draftFrom(p: Profile): Draft {
  return {
    role: p.role_tag ?? "",
    company: p.company_name ?? "",
    description: p.company_description ?? "",
    topics: (p.recurring_topics ?? []).join(", "),
  };
}

export function GeneralTab() {
  const t = useT();
  const { user, set, theme } = useStore();
  const { byCode, loading: plansLoading } = usePlans();

  const [profile, setProfile] = useState<Profile | null>(null);
  const [loadError, setLoadError] = useState(false);

  const load = useCallback(() => {
    setLoadError(false);
    api<{ user: Profile }>("/me")
      .then((r) => setProfile(r.user))
      .catch(() => setLoadError(true));
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  // --- avatar --------------------------------------------------------------
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [avatarError, setAvatarError] = useState<string | null>(null);

  async function uploadAvatar(file: File) {
    setAvatarError(null);
    if (!AVATAR_TYPES.includes(file.type)) return setAvatarError(t("general.avatar.badType"));
    if (file.size > AVATAR_MAX) return setAvatarError(t("general.avatar.tooLarge"));
    setUploading(true);
    try {
      const slot = await api<{ key: string; upload_url: string; upload_headers: Record<string, string> }>(
        "/profile/avatar",
        { method: "POST", json: { content_type: file.type, bytes: file.size } },
      );
      const put = await fetch(slot.upload_url, { method: "PUT", headers: slot.upload_headers, body: file });
      if (!put.ok) throw new Error(`upload_${put.status}`);
      const me = await api<{ user: { avatar_url: string | null } }>("/profile/avatar/complete", {
        method: "POST",
        json: { key: slot.key },
      });
      set("user", { ...user, avatarUrl: me.user.avatar_url });
    } catch (err) {
      const code = err instanceof ApiError ? err.code : null;
      setAvatarError(
        code === "payload_too_large"
          ? t("general.avatar.tooLarge")
          : code === "unsupported_media_type"
            ? t("general.avatar.badType")
            : code === "not_configured"
              ? t("general.avatar.notConfigured")
              : t("general.avatar.failed"),
      );
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function removeAvatar() {
    setAvatarError(null);
    setUploading(true);
    try {
      await api("/profile/avatar", { method: "DELETE" });
      set("user", { ...user, avatarUrl: null });
    } catch {
      setAvatarError(t("general.avatar.failed"));
    } finally {
      setUploading(false);
    }
  }

  // --- display name -------------------------------------------------------
  const [editingName, setEditingName] = useState(false);
  const [name, setName] = useState(user.displayName);
  const nameSave = useSaveState();

  async function saveName() {
    const value = name.trim();
    setEditingName(false);
    if (value === user.displayName) return;
    if (!value) {
      setName(user.displayName);
      nameSave.fail(t("general.name.empty"));
      return;
    }
    const ok = await nameSave.run(() => api("/profile", { method: "PATCH", json: { display_name: value } }));
    if (ok !== undefined) set("user", { ...user, displayName: value });
    else setName(user.displayName);
  }

  // --- professional profile: autosave -------------------------------------
  const [draft, setDraft] = useState<Draft | null>(null);
  const savedDraft = useRef<Draft | null>(null);
  const profileSave = useSaveState();

  useEffect(() => {
    if (profile && !draft) {
      const d = draftFrom(profile);
      setDraft(d);
      savedDraft.current = d;
    }
  }, [profile, draft]);

  useEffect(() => {
    if (!draft || !savedDraft.current) return;
    const prev = savedDraft.current;
    const payload: Record<string, unknown> = {};
    if (draft.role !== prev.role) payload.role_tag = draft.role.trim();
    if (draft.company !== prev.company) payload.company_name = draft.company.trim();
    if (draft.description !== prev.description) payload.company_description = draft.description.trim();
    if (draft.topics !== prev.topics) payload.recurring_topics = draft.topics;
    if (!Object.keys(payload).length) return;
    const timer = window.setTimeout(async () => {
      const ok = await profileSave.run(() => api("/profile", { method: "PATCH", json: payload }));
      if (ok !== undefined) {
        savedDraft.current = draft;
        if ("role_tag" in payload) set("user", { ...user, role: draft.role.trim() || null });
      }
    }, 900);
    return () => window.clearTimeout(timer);
    // `user` and `set` are read at save time; the draft is what triggers it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft]);

  // --- language -----------------------------------------------------------
  const langSave = useSaveState();
  async function switchLanguage(locale: Locale) {
    if (locale === t.locale) return;
    const ok = await langSave.run(() => api("/profile", { method: "PATCH", json: { ui_locale: locale } }));
    if (ok !== undefined) applyLocale(locale);
  }

  if (loadError) {
    return (
      <div role="alert" className="surface flex flex-col items-center gap-3 rounded-2xl px-6 py-10 text-center">
        <p className="text-[0.875rem] text-[var(--ink-2)]">{t("errors.generic")}</p>
        <Button size="sm" onClick={load}>
          {t("common.retry")}
        </Button>
      </div>
    );
  }
  if (!profile || !draft) return <SettingsSkeleton />;

  const plan = byCode(user.plan);
  const planName = plan?.display_name ?? user.plan;
  const currentTheme: ThemeChoice = theme === "dark" ? "dark" : theme === "light" ? "light" : "system";
  const nextTheme = THEME_ORDER[(THEME_ORDER.indexOf(currentTheme) + 1) % THEME_ORDER.length];
  const themeLabel =
    currentTheme === "dark"
      ? t("general.appearance.dark")
      : currentTheme === "light"
        ? t("general.appearance.light")
        : t("general.appearance.system");
  const themeIcon =
    currentTheme === "dark" ? (
      <Moon size={15} className="text-[var(--muted)]" />
    ) : currentTheme === "light" ? (
      <Sun size={15} className="text-[var(--muted)]" />
    ) : (
      <ThemeSystem size={15} className="text-[var(--muted)]" />
    );

  return (
    <>
      <SettingsCard icon={<User size={18} variant="Bold" />} title={t("general.profile.title")} subtitle={t("general.profile.subtitle")}>
        <SettingsRow
          title={t("general.avatar.title")}
          description={
            <>
              {t("general.avatar.hint")}
              <span className="sr-only"> · {t("general.avatar.types")}</span>
            </>
          }
          extra={
            avatarError ? (
              <p role="alert" className="mt-1 text-[0.75rem] text-[var(--color-danger)]">
                {avatarError}
              </p>
            ) : null
          }
          control={
            <div className="flex flex-col items-center gap-2">
              <Avatar name={user.displayName} url={user.avatarUrl} size={56} />
              <div className="flex gap-2">
                <PillButton disabled={uploading} onClick={() => fileRef.current?.click()}>
                  {uploading
                    ? t("general.avatar.uploading")
                    : user.avatarUrl
                      ? t("general.avatar.change")
                      : t("general.avatar.upload")}
                </PillButton>
                {user.avatarUrl ? (
                  <PillButton variant="danger" disabled={uploading} onClick={() => void removeAvatar()}>
                    {t("general.avatar.remove")}
                  </PillButton>
                ) : null}
              </div>
              <input
                ref={fileRef}
                type="file"
                accept={AVATAR_TYPES.join(",")}
                className="sr-only"
                aria-label={t("general.avatar.title")}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void uploadAvatar(f);
                }}
              />
            </div>
          }
        />

        <SettingsRow
          title={t("general.name.title")}
          control={
            <div className="flex flex-col items-end">
              {editingName ? (
                <Input
                  autoFocus
                  className="w-52 py-1.5"
                  aria-label={t("general.name.title")}
                  maxLength={120}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  onBlur={() => void saveName()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void saveName();
                    if (e.key === "Escape") {
                      setName(user.displayName);
                      setEditingName(false);
                    }
                  }}
                />
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setName(user.displayName);
                    setEditingName(true);
                  }}
                  aria-label={t("general.name.edit")}
                  className="inline-flex items-center gap-2 rounded-lg px-1.5 py-1 text-[0.875rem] text-[var(--ink)] transition hover:bg-[var(--sunken)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
                >
                  <bdi>{user.displayName}</bdi>
                  <Pencil size={13} variant="Bold" className="text-[var(--muted)]" />
                </button>
              )}
              <InlineSaveStatus state={nameSave.state} message={nameSave.message} className="mt-1 empty:mt-0" />
            </div>
          }
        />

        {/* FR-AUTH-006: the address is the identity key for OAuth links. */}
        <SettingsRow
          title={profile.email ? t("general.email.title") : (t.locale === "he" ? "טלפון מאומת" : "Verified phone")}
          description={
            <>
              {profile.email ? t("general.email.immutable") : (t.locale === "he" ? "הכניסה לחשבון באמצעות קוד בסמס" : "Sign in using an SMS code")}
              <span className="sr-only">. {t("general.email.immutableHint")}</span>
            </>
          }
          control={
            <div className="flex items-center gap-2" title={t("general.email.immutableHint")}>
              {!!profile.email && profile.email_verified === false ? <Pill tone="warn">{t("general.email.unverified")}</Pill> : null}
              <span className="text-[0.875rem] text-[var(--ink)]">
                <bdi dir="ltr">{profile.email || profile.login_phone}</bdi>
              </span>
              {profile.email_verified !== false ? <span className="sr-only">{t("general.email.verified")}</span> : null}
            </div>
          }
          extra={
            !!profile.email && profile.email_verified === false ? (
              <div className="mt-3">
                <VerifyEmailBanner email={profile.email} onVerified={load} />
              </div>
            ) : null
          }
        />

        <SettingsRow title={t.locale === "he" ? "כניסה בסמס" : "SMS sign-in"}
          description={t.locale === "he" ? "קוד חד פעמי לטלפון, לאותו חשבון וללא סיסמה." : "A one-time code for this account, without a password."}
          control={profile.phone_verified ? <bdi dir="ltr">{profile.login_phone}</bdi> : <PhoneAuth mode="link" onComplete={load} />}
        />

        {/* FR-SET-004: the plan's name is read from app.plans, not a local table. */}
        <SettingsRow
          last
          title={t("general.plan.title")}
          control={
            <div className="flex items-center gap-2.5">
              <Link
                href="/settings?tab=billing"
                aria-label={plansLoading ? t("general.plan.manage") : `${planName} · ${t("general.plan.manage")}`}
                className="rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-500)]"
              >
                <Pill>{plansLoading ? t("general.plan.loading") : <bdi>{planName}</bdi>}</Pill>
              </Link>
              <Link
                href="/pricing"
                className="text-[0.75rem] text-[var(--muted)] hover:text-[var(--accent-brand)] hover:underline"
              >
                {t("general.plan.upgrade")}
              </Link>
            </div>
          }
        />
      </SettingsCard>

      <SettingsCard
        icon={<Pencil size={17} variant="Bold" />}
        title={t("general.professional.title")}
        subtitle={t("general.professional.subtitle")}
        action={<InlineSaveStatus state={profileSave.state} message={profileSave.message} />}
      >
        <div className="space-y-4 pt-3">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t("general.professional.role")} id="st-role">
              <Input
                id="st-role"
                className="py-1.5"
                maxLength={120}
                placeholder={t("general.professional.rolePlaceholder")}
                value={draft.role}
                onChange={(e) => setDraft({ ...draft, role: e.target.value })}
              />
            </Field>
            <Field label={t("general.professional.company")} id="st-company">
              <Input
                id="st-company"
                className="py-1.5"
                maxLength={200}
                placeholder={t("general.professional.companyPlaceholder")}
                value={draft.company}
                onChange={(e) => setDraft({ ...draft, company: e.target.value })}
              />
            </Field>
          </div>
          <Field label={t("general.professional.description")} id="st-does">
            <Textarea
              id="st-does"
              rows={2}
              className="min-h-[3.875rem]"
              maxLength={2000}
              placeholder={t("general.professional.descriptionPlaceholder")}
              value={draft.description}
              onChange={(e) => setDraft({ ...draft, description: e.target.value })}
            />
          </Field>
          <Field label={t("general.professional.topics")} id="st-topics">
            <Textarea
              id="st-topics"
              rows={2}
              className="min-h-[3.875rem]"
              aria-describedby="st-topics-hint"
              placeholder={t("general.professional.topicsPlaceholder")}
              value={draft.topics}
              onChange={(e) => setDraft({ ...draft, topics: e.target.value })}
            />
            <p id="st-topics-hint" className="sr-only">
              {t("general.professional.topicsHint")}
            </p>
          </Field>
        </div>
      </SettingsCard>

      <SettingsCard
        icon={<ThemeSystem size={18} variant="Bold" />}
        title={t("general.appearance.title")}
        subtitle={t("general.appearance.subtitle")}
      >
        <SettingsRow
          title={t("general.appearance.theme")}
          description={t("general.appearance.themeHint")}
          control={
            <PillButton
              icon={themeIcon}
              onClick={() => set("theme", nextTheme)}
              aria-label={t("general.appearance.cycle", { theme: themeLabel })}
            >
              {themeLabel}
            </PillButton>
          }
        />
        {/* NFR-004: interface language and transcription language are separate
            settings. C22: this switch changes the interface for real. */}
        <SettingsRow
          last
          title={t("general.appearance.language")}
          description={t("general.appearance.languageHint")}
          control={
            <div className="flex flex-col items-end">
              <div className="flex gap-1.5" role="group" aria-label={t("general.appearance.language")}>
                {LOCALES.map((l) => (
                  <button
                    key={l}
                    type="button"
                    lang={l}
                    onClick={() => void switchLanguage(l)}
                    aria-pressed={t.locale === l}
                    disabled={langSave.state === "saving"}
                    className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-[0.8125rem] font-medium transition focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] ${
                      t.locale === l
                        ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)] text-[var(--accent-brand-strong)]"
                        : "border-[var(--line-strong)] text-[var(--ink-2)] hover:border-[var(--color-brand-300)]"
                    }`}
                  >
                    <Globe size={14} />
                    {LOCALE_NAME[l]}
                  </button>
                ))}
              </div>
              <InlineSaveStatus
                state={langSave.state}
                message={langSave.state === "saving" ? t("general.appearance.switching") : langSave.message}
                className="mt-1 empty:mt-0"
              />
            </div>
          }
        />
        <p className="sr-only">{t("general.appearance.current", { theme: themeLabel })}</p>
      </SettingsCard>
    </>
  );
}
