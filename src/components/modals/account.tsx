"use client";

import { useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { Field, Input, Textarea } from "@/components/ui/primitives";
import { SaveStatus, useSaveState } from "@/components/ui/SaveStatus";
import { api, useStore } from "@/lib/store";
import { useT } from "@/lib/i18n/client";
import { Footer } from "./shared";

/**
 * The quick profile editor from the utility rail. The same fields as
 * Settings → General's professional profile (C4), saved to the same endpoint.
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
      title={t("general.professional.title")}
      width="lg"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-3">
          <SaveStatus state={save.state} message={save.message} />
          <Footer primary={t("common.save")} onCancel={onClose} onPrimary={() => void submit()} />
        </div>
      }
    >
      <p className="text-[0.875rem] leading-6 text-[var(--ink-2)]">{t("general.professional.subtitle")}</p>

      <div className="mt-4 space-y-3" aria-busy={loading}>
        <Field label={t("general.name.title")} id="ac-name">
          <Input
            id="ac-name"
            maxLength={120}
            value={form.displayName}
            onChange={(e) => setForm({ ...form, displayName: e.target.value })}
          />
        </Field>
        <Field label={t("general.professional.role")} id="ac-role">
          <Input
            id="ac-role"
            maxLength={120}
            placeholder={t("general.professional.rolePlaceholder")}
            value={form.role}
            onChange={(e) => setForm({ ...form, role: e.target.value })}
          />
        </Field>
        <Field label={t("general.professional.company")} id="ac-company">
          <Input
            id="ac-company"
            maxLength={200}
            placeholder={t("general.professional.companyPlaceholder")}
            value={form.company}
            onChange={(e) => setForm({ ...form, company: e.target.value })}
          />
        </Field>
        <Field label={t("general.professional.description")} id="ac-does">
          <Textarea
            id="ac-does"
            maxLength={2000}
            placeholder={t("general.professional.descriptionPlaceholder")}
            value={form.description}
            onChange={(e) => setForm({ ...form, description: e.target.value })}
          />
        </Field>
        <Field label={t("general.professional.topics")} id="ac-topics" hint={t("general.professional.topicsHint")}>
          <Textarea
            id="ac-topics"
            placeholder={t("general.professional.topicsPlaceholder")}
            value={form.topics}
            onChange={(e) => setForm({ ...form, topics: e.target.value })}
          />
        </Field>
      </div>
    </Modal>
  );
}
