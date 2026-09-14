"use client";

import { useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { Field, Input, Textarea } from "@/components/ui/primitives";
import { useSaveState } from "@/components/ui/SaveStatus";
import { InlineSaveStatus } from "@/components/settings/ui";
import { api, useStore } from "@/lib/store";
import { useT } from "@/lib/i18n/client";
import { Footer } from "./shared";

/**
 * The quick profile editor from the utility rail ("הגדרות חשבון", reference
 * 19). The same fields as Settings → General's professional profile (C4),
 * saved to the same endpoint.
 *
 * It used to hand companyName and the rest to the store's patchUser, which
 * sent only the name and role — so everything else looked saved and was lost.
 */

interface Form {
  displayName: string;
  role: string;
  company: string;
  description: string;
  topics: string;
}

const EMPTY: Form = { displayName: "", role: "", company: "", description: "", topics: "" };

export function AccountSettingsModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT();
  const { user, set } = useStore();
  const [form, setForm] = useState<Form>(EMPTY);
  const [loading, setLoading] = useState(false);
  const save = useSaveState();

  // ModalHost keeps every modal mounted, so the form is re-read from the
  // server on each closed→open transition — never frozen at page load.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setForm({ ...EMPTY, displayName: user.displayName, role: user.role ?? "" });
      save.reset();
      setLoading(true);
      api<{
        user: {
          display_name: string;
          role_tag: string | null;
          company_name: string | null;
          company_description: string | null;
          recurring_topics: string[] | null;
        };
      }>("/me")
        .then((r) =>
          setForm({
            displayName: r.user.display_name,
            role: r.user.role_tag ?? "",
            company: r.user.company_name ?? "",
            description: r.user.company_description ?? "",
            topics: (r.user.recurring_topics ?? []).join(", "),
          }),
        )
        .catch(() => {})
        .finally(() => setLoading(false));
    }
  }

  async function submit() {
    if (!form.displayName.trim()) {
      save.fail(t("general.name.empty"));
      return;
    }
    const ok = await save.run(() =>
      api("/profile", {
        method: "PATCH",
        json: {
          display_name: form.displayName.trim(),
          role_tag: form.role.trim(),
          company_name: form.company.trim(),
          company_description: form.description.trim(),
          recurring_topics: form.topics,
        },
      }),
    );
    if (ok !== undefined) {
      set("user", { ...user, displayName: form.displayName.trim(), role: form.role.trim() || null });
      onClose();
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t("general.modal.title")}
      footer={
        <Footer
          primary={t("common.save")}
          disabled={save.state === "saving"}
          onCancel={onClose}
          onPrimary={() => void submit()}
        />
      }
    >
      <p className="text-[0.9375rem] leading-7 text-[var(--ink-2)]">{t("general.modal.intro")}</p>

      <div aria-busy={loading}>
        <h3 className="mt-5 text-[0.8125rem] font-bold text-[var(--ink)]">{t("general.modal.identity")}</h3>
        <div className="mt-2">
          <Field label={t("general.name.title")} id="ac-name">
            <Input
              id="ac-name"
              className="py-2"
              maxLength={120}
              value={form.displayName}
              onChange={(e) => setForm({ ...form, displayName: e.target.value })}
            />
          </Field>
        </div>

        <h3 className="mt-5 text-[0.8125rem] font-bold text-[var(--ink)]">{t("general.modal.professional")}</h3>
        <p className="mt-0.5 text-[0.75rem] text-[var(--muted)]">{t("general.modal.professionalHint")}</p>

        <div className="mt-3 space-y-3">
          <Field label={t("general.professional.role")} id="ac-role">
            <Input
              id="ac-role"
              className="py-2"
              maxLength={120}
              placeholder={t("general.modal.rolePlaceholder")}
              value={form.role}
              onChange={(e) => setForm({ ...form, role: e.target.value })}
            />
          </Field>
          <Field label={t("general.professional.company")} id="ac-company">
            <Input
              id="ac-company"
              className="py-2"
              maxLength={200}
              placeholder={t("general.professional.companyPlaceholder")}
              value={form.company}
              onChange={(e) => setForm({ ...form, company: e.target.value })}
            />
          </Field>
          <Field label={t("general.professional.description")} id="ac-does">
            <Textarea
              id="ac-does"
              rows={2}
              className="min-h-[3.5rem]"
              maxLength={2000}
              placeholder={t("general.professional.descriptionPlaceholder")}
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
            />
          </Field>
          <Field label={t("general.professional.topics")} id="ac-topics">
            <Textarea
              id="ac-topics"
              rows={2}
              className="min-h-[3.5rem]"
              aria-describedby="ac-topics-hint"
              placeholder={t("general.professional.topicsPlaceholder")}
              value={form.topics}
              onChange={(e) => setForm({ ...form, topics: e.target.value })}
            />
            <p id="ac-topics-hint" className="sr-only">
              {t("general.professional.topicsHint")}
            </p>
          </Field>
        </div>
      </div>

      {/* FR-SET-003: a save is said out loud; the line has no height until it does. */}
      <InlineSaveStatus state={save.state} message={save.message} className="mt-3 empty:mt-0" />
    </Modal>
  );
}
