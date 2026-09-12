"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Globe, Moon, Pencil, Sun, ThemeSystem, User } from "@/components/icons";
import { Avatar } from "@/components/shell/NavSidebar";
import { SettingsSkeleton } from "@/components/skeletons";
import { VerifyEmailBanner } from "@/components/auth/VerifyEmailBanner";
import { Button } from "@/components/ui/Button";
import { Field, Input, Pill, SectionCard, SettingRow, Textarea } from "@/components/ui/primitives";
import { SaveStatus, useSaveState } from "@/components/ui/SaveStatus";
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
 */

interface Profile {
  email: string;
  email_verified?: boolean;
  role_tag: string | null;
  company_name: string | null;
  company_description: string | null;
  recurring_topics: string[] | null;
}

const AVATAR_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const AVATAR_MAX = 2 * 1024 * 1024;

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
      <div role="alert" className="surface flex flex-col items-center gap-3 px-6 py-10 text-center">
        <p className="text-[0.875rem] text-[var(--ink-2)]">{t("errors.generic")}</p>
        <Button size="sm" onClick={load}>
          {t("common.retry")}
        </Button>
      </div>
    );
  }
  if (!profile || !draft) return <SettingsSkeleton />;

  const plan = byCode(user.plan);
  const themeLabel = theme === "dark" ? t("general.appearance.dark") : theme === "light" ? t("general.appearance.light") : t("general.appearance.system");

  return (
    <>
      <SectionCard icon={<User size={17} />} title={t("general.profile.title")} subtitle={t("general.profile.subtitle")}>
        <div className="border-t border-[var(--line)]">
          <SettingRow
            title={t("general.avatar.title")}
            description={t("general.avatar.hint")}
            control={
              <div className="flex flex-col items-center gap-2">
                <Avatar name={user.displayName} url={user.avatarUrl} size={48} />
                <div className="flex gap-2">
                  <Button size="sm" variant="secondary" disabled={uploading} onClick={() => fileRef.current?.click()}>
                    {uploading ? t("general.avatar.uploading") : user.avatarUrl ? t("general.avatar.change") : t("general.avatar.upload")}
                  </Button>
                  {user.avatarUrl ? (
                    <Button size="sm" variant="danger" disabled={uploading} onClick={() => void removeAvatar()}>
                      {t("general.avatar.remove")}
                    </Button>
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
          {avatarError ? (
            <p role="alert" className="border-b border-[var(--line)] px-6 py-2 text-[0.8125rem] text-[var(--color-danger)]">
              {avatarError}
            </p>
          ) : null}

          <SettingRow
            title={t("general.name.title")}
            control={
              <div className="flex flex-col items-end gap-1">
                {editingName ? (
                  <Input
                    autoFocus
                    className="w-52"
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
                    className="inline-flex items-center gap-2 rounded-lg px-2 py-1 text-[0.9rem] text-[var(--ink)] transition hover:bg-[var(--sunken)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
                  >
                    <Pencil size={13} className="text-[var(--accent-brand)]" />
                    <bdi>{user.displayName}</bdi>
                  </button>
                )}
                <SaveStatus state={nameSave.state} message={nameSave.message} />
              </div>
            }
          />

          {/* FR-AUTH-006: the address is the identity key for OAuth links. */}
          <SettingRow
            title={t("general.email.title")}
            description={t("general.email.immutable")}
            control={
              <div className="flex items-center gap-2">
                <span className="text-[0.9rem] text-[var(--muted)]">
                  <bdi>{profile.email}</bdi>
                </span>
                <Pill tone={profile.email_verified === false ? "warn" : "ok"}>
                  {profile.email_verified === false ? t("general.email.unverified") : t("general.email.verified")}
                </Pill>
              </div>
            }
          />
          {profile.email_verified === false ? (
            <div className="border-b border-[var(--line)] px-6 py-3">
              <VerifyEmailBanner email={profile.email} onVerified={load} />
            </div>
          ) : null}

          {/* FR-SET-004: the plan's name is read from app.plans, not a local table. */}
          <SettingRow
            last
            title={t("general.plan.title")}
            control={
              <div className="flex items-center gap-3">
                <Pill>{plansLoading ? t("general.plan.loading") : <bdi>{plan?.display_name ?? user.plan}</bdi>}</Pill>
                <Link href="/settings?tab=billing" className="text-[0.8125rem] font-medium text-[var(--accent-brand)] hover:underline">
                  {t("general.plan.manage")}
                </Link>
                <Link href="/pricing" className="text-[0.8125rem] font-medium text-[var(--accent-brand)] hover:underline">
                  {t("general.plan.compare")}
                </Link>
              </div>
            }
          />
        </div>
      </SectionCard>

      <SectionCard
        icon={<Pencil size={16} />}
        title={t("general.professional.title")}
        subtitle={t("general.professional.subtitle")}
        action={<SaveStatus state={profileSave.state} message={profileSave.message} />}
      >
        <div className="space-y-4 border-t border-[var(--line)] px-6 py-5">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t("general.professional.role")} id="st-role">
              <Input
                id="st-role"
                maxLength={120}
                placeholder={t("general.professional.rolePlaceholder")}
                value={draft.role}
                onChange={(e) => setDraft({ ...draft, role: e.target.value })}
              />
            </Field>
            <Field label={t("general.professional.company")} id="st-company">
              <Input
                id="st-company"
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
              maxLength={2000}
              placeholder={t("general.professional.descriptionPlaceholder")}
              value={draft.description}
              onChange={(e) => setDraft({ ...draft, description: e.target.value })}
            />
          </Field>
          <Field label={t("general.professional.topics")} id="st-topics" hint={t("general.professional.topicsHint")}>
            <Textarea
              id="st-topics"
              placeholder={t("general.professional.topicsPlaceholder")}
              value={draft.topics}
              onChange={(e) => setDraft({ ...draft, topics: e.target.value })}
            />
          </Field>
        </div>
      </SectionCard>

      <SectionCard
        icon={<ThemeSystem size={17} />}
        title={t("general.appearance.title")}
        subtitle={t("general.appearance.subtitle")}
      >
        <div className="border-t border-[var(--line)]">
          <SettingRow
            title={t("general.appearance.theme")}
            description={t("general.appearance.themeHint")}
            control={
              <div className="flex gap-1.5" role="group" aria-label={t("general.appearance.theme")}>
                {(
                  [
                    { v: "light", label: t("general.appearance.light"), icon: <Sun size={14} /> },
                    { v: "dark", label: t("general.appearance.dark"), icon: <Moon size={14} /> },
                    { v: "system", label: t("general.appearance.system"), icon: <ThemeSystem size={14} /> },
                  ] as const
                ).map((o) => (
                  <button
                    key={o.v}
                    type="button"
                    onClick={() => set("theme", o.v)}
                    aria-pressed={theme === o.v}
                    className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[0.8125rem] font-semibold transition focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] ${
                      theme === o.v
                        ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)] text-[var(--accent-brand-strong)]"
                        : "border-[var(--line-strong)] text-[var(--ink-2)] hover:border-[var(--color-brand-300)]"
                    }`}
                  >
                    {o.icon}
                    {o.label}
                  </button>
                ))}
              </div>
            }
          />
          {/* NFR-004: interface language and transcription language are separate
              settings. C22: this switch changes the interface for real. */}
          <SettingRow
            last
            title={t("general.appearance.language")}
            description={t("general.appearance.languageHint")}
            control={
              <div className="flex flex-col items-end gap-1">
                <div className="flex gap-1.5" role="group" aria-label={t("general.appearance.language")}>
                  {LOCALES.map((l) => (
                    <button
                      key={l}
                      type="button"
                      lang={l}
                      onClick={() => void switchLanguage(l)}
                      aria-pressed={t.locale === l}
                      disabled={langSave.state === "saving"}
                      className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[0.8125rem] font-semibold transition focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] ${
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
                <SaveStatus
                  state={langSave.state}
                  message={langSave.state === "saving" ? t("general.appearance.switching") : langSave.message}
                />
              </div>
            }
          />
        </div>
        <p className="sr-only">{t("general.appearance.current", { theme: themeLabel })}</p>
      </SectionCard>
    </>
  );
}
