"use client";

import { useState } from "react";
import { TriangleAlert } from "@/components/icons";
import { Modal } from "@/components/ui/Modal";
import { GCalMark, ZoomMark } from "@/components/icons/brands";
import { brand } from "@/lib/brand";
import { useT } from "@/lib/i18n/client";
import { api, ApiError } from "@/lib/store";
import { Footer, ScopeNote } from "./shared";

/**
 * Connecting a calendar or Zoom. FR-INT-001/010/014, contract C18
 *
 * The OAuth start carries `return_to`, so the provider sends the person back
 * to the page they started from (onboarding returns to its step), and a
 * failure to start is said here rather than swallowed.
 */
export function useConnect() {
  const t = useT();
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function connect(kind: "google_calendar" | "zoom", returnTo?: string) {
    setConnecting(true);
    setError(null);
    try {
      const here = returnTo ?? `${window.location.pathname}${window.location.search}`;
      const { authorize_url } = await api<{ authorize_url: string }>(`/integrations/${kind}/connect`, {
        method: "POST",
        json: { return_to: here },
      });
      window.location.href = authorize_url;
    } catch (err) {
      setConnecting(false);
      setError(
        err instanceof ApiError && err.code === "not_configured" ? t("cap.connect.notConfigured") : t("cap.connect.failed"),
      );
    }
  }

  return { connect, connecting, error, clearError: () => setError(null) };
}

export function ConnectZoomModal({ open, onClose, returnTo }: { open: boolean; onClose: () => void; returnTo?: string }) {
  const t = useT();
  const { connect, connecting, error, clearError } = useConnect();
  return (
    <Modal
      open={open}
      onClose={() => {
        clearError();
        onClose();
      }}
      title={t("cap.connect.zoom.title")}
      footer={
        <Footer
          primary={connecting ? t("cap.connect.zoom.redirecting") : t("cap.connect.zoom.cta")}
          disabled={connecting}
          onCancel={onClose}
          onPrimary={() => void connect("zoom", returnTo)}
        />
      }
    >
      <p className="text-[0.9rem] leading-6 text-[var(--ink-2)]">
        {t.rich("cap.connect.zoom.body", { brand: <bdi>{brand.name}</bdi>, zoom: <bdi>Zoom</bdi> })}
      </p>

      {/* FR-INT-014: said before the attempt, not discovered after it fails. */}
      <div className="mt-4 flex gap-2.5 rounded-xl border border-[var(--color-warn)] bg-[var(--color-warn-soft)] p-3.5 text-[0.8125rem] leading-5 text-[var(--ink)]">
        <TriangleAlert size={16} className="mt-0.5 shrink-0 text-[var(--color-warn)]" />
        <div>
          <p className="font-bold">{t("cap.connect.zoom.basicTitle")}</p>
          <p className="mt-0.5">{t.rich("cap.connect.zoom.basicBody", { zoom: <bdi>Zoom</bdi> })}</p>
        </div>
      </div>

      <ScopeNote icon={<ZoomMark size={18} />} reads={t("cap.connect.zoom.reads")} never={t("cap.connect.zoom.never")} />
      {error ? (
        <p role="alert" className="mt-3 text-[0.8125rem] text-[var(--color-danger)]">
          {error}
        </p>
      ) : null}
    </Modal>
  );
}

export function ConnectCalendarModal({ open, onClose, returnTo }: { open: boolean; onClose: () => void; returnTo?: string }) {
  const t = useT();
  const { connect, connecting, error, clearError } = useConnect();
  return (
    <Modal
      open={open}
      onClose={() => {
        clearError();
        onClose();
      }}
      title={t("cap.connect.calendar.title")}
      footer={
        <Footer
          primary={connecting ? t("cap.connect.calendar.redirecting") : t("cap.connect.calendar.cta")}
          disabled={connecting}
          onCancel={onClose}
          onPrimary={() => void connect("google_calendar", returnTo)}
        />
      }
    >
      <p className="text-[0.9rem] leading-6 text-[var(--ink-2)]">
        {t.rich("cap.connect.calendar.body", {
          brand: <bdi>{brand.name}</bdi>,
          meet: <bdi>Google Meet</bdi>,
          zoom: <bdi>Zoom</bdi>,
          teams: <bdi>Microsoft Teams</bdi>,
        })}
      </p>
      <ScopeNote
        icon={<GCalMark size={18} />}
        reads={t("cap.connect.calendar.reads")}
        never={t("cap.connect.calendar.never")}
      />
      {error ? (
        <p role="alert" className="mt-3 text-[0.8125rem] text-[var(--color-danger)]">
          {error}
        </p>
      ) : null}
    </Modal>
  );
}
