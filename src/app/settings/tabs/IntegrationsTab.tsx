"use client";

import { WhatsappJoinCard } from "@/components/settings/WhatsappJoinCard";
import { showIntegration, zoomAccountConnectionEnabled } from "@/lib/integration-visibility";
import { useCallback, useEffect, useState } from "react";
import { Link2, Settings as SettingsIcon, TriangleAlert, Unplug } from "@/components/icons";
import { Pill } from "@/components/ui/primitives";
import { Skeleton } from "@/components/ui/Skeleton";
import { PillButton, SettingsCard, SettingsRow } from "@/components/settings/ui";
import { ConnectCalendarModal, ConnectMicrosoftModal, ConnectZoomModal } from "@/components/modals/connect";
import { ConnectWhatsAppModal } from "@/components/modals";
import { useDeliverySettings } from "@/components/modals/delivery";
import { formatDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { api, useStore } from "@/lib/store";

/**
 * Connections. FR-INT-001–005, FR-INT-010–014
 *
 * Each connection says what it is doing, not just whether a token exists: when
 * it last synced, and — the case that used to be silent — that the provider
 * revoked it or it expired, so auto-join has stopped until it is reconnected
 * (FR-INT-005). Zoom's connect step warns about Basic accounts first
 * (FR-INT-014). Disconnecting revokes upstream and removes synced meetings.
 *
 * Drawn as the reference capture (33): one card, a row per connection with
 * what it reads, and a rounded "חבר" button on the end side.
 */

interface ServerRow {
  kind: "google_calendar" | "zoom" | "microsoft" | "whatsapp";
  external_account: string | null;
  status: "active" | "expired" | "revoked" | "error";
  last_sync_at: string | null;
  last_error: string | null;
  expiring: boolean;
}

interface ListPayload {
  data: ServerRow[];
  configured: { google_calendar: boolean; zoom: boolean; microsoft: boolean; whatsapp: boolean };
}

type Modal = "gcal" | "zoom" | "microsoft" | "whatsapp" | null;

export function IntegrationsTab() {
  const t = useT();
  const { refresh } = useStore();
  // WhatsApp is a delivery opt-in (a consented number), not an OAuth
  // integration: its state lives in the delivery settings, as in its modal.
  const whatsapp = useDeliverySettings(true);
  const [list, setList] = useState<ListPayload | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [modal, setModal] = useState<Modal>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ tone: "ok" | "error"; text: string; code?: string } | null>(null);

  const load = useCallback(async () => {
    setLoadError(false);
    try {
      setList(await api<ListPayload>("/integrations"));
    } catch {
      setLoadError(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // The OAuth callback returns here with ?connected=… or ?error=… (C18).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const connected = params.get("connected");
    const error = params.get("error");
    const errorCode = params.get("error_code")?.match(/^AADSTS\d{4,6}$/)?.[0];
    if (connected) {
      setBanner({
        tone: "ok",
        text: connected === "zoom" ? t("cap.integrationsTab.connectedZoom") : t("cap.integrationsTab.connectedCalendar"),
      });
    } else if (error) {
      setBanner({
        tone: "error",
        text:
          error === "account_mismatch"
            ? t("cap.integrationsTab.mismatch")
            : error === "access_denied"
              ? t("cap.integrationsTab.denied")
              : t("onboarding.connect.failed"),
        // Microsoft's AADSTS code is what an admin needs to look the refusal up.
        ...(errorCode ? { code: errorCode } : {}),
      });
    }
    // Read once, from the URL the callback landed on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function disconnect(kind: "google_calendar" | "zoom" | "microsoft" | "whatsapp") {
    if (!window.confirm(t("cap.integrationsTab.confirmDisconnect"))) return;
    setBusy(kind);
    setBanner(null);
    try {
      if (kind === "whatsapp") {
        // Revokes the consent and forgets the number (FR-DLV-022).
        await api("/delivery/whatsapp", { method: "DELETE" });
        setBanner({ tone: "ok", text: t("cap.integrationsTab.disconnected") });
        await Promise.all([whatsapp.reload(), refresh()]);
        return;
      }
      const res = await api<{ revocation?: string }>(`/integrations/${kind}`, { method: "DELETE" });
      setBanner({
        tone: "ok",
        text:
          res.revocation === "pending"
            ? t("cap.integrationsTab.revocationPending")
            : res.revocation === "not_applicable"
              ? t("cap.integrationsTab.disconnected")
              : t("cap.integrationsTab.revoked"),
      });
      await Promise.all([load(), refresh()]);
    } catch {
      setBanner({ tone: "error", text: t("cap.integrationsTab.disconnectFailed") });
    } finally {
      setBusy(null);
    }
  }

  const rows: {
    kind: "google_calendar" | "zoom" | "microsoft" | "whatsapp";
    label: string;
    scopes: string;
    modal: Exclude<Modal, null>;
  }[] = [
    { kind: "google_calendar", label: t("cap.rail.gcal"), scopes: t("cap.integrationsTab.scopes.google_calendar"), modal: "gcal" },
    { kind: "microsoft", label: t("cap.rail.outlook"), scopes: t("cap.integrationsTab.scopes.microsoft"), modal: "microsoft" },
    { kind: "zoom", label: t("cap.rail.zoom"), scopes: t("cap.integrationsTab.scopes.zoom"), modal: "zoom" },
    { kind: "whatsapp", label: t("cap.rail.whatsapp"), scopes: t("cap.integrationsTab.scopes.whatsapp"), modal: "whatsapp" },
  ];

  const visibleRows = rows.filter((r) => showIntegration(r.kind, !!list?.data.some((d) => d.kind === r.kind)));

  return (
    <>
      <SettingsCard
        icon={<SettingsIcon size={18} variant="Bold" />}
        title={t("cap.integrationsTab.title")}
        subtitle={t("cap.integrationsTab.subtitle")}
      >
        {banner ? (
          <p
            role={banner.tone === "error" ? "alert" : "status"}
            className={`mt-4 rounded-xl px-3.5 py-2.5 text-[0.8125rem] leading-5 ${
              banner.tone === "error"
                ? "bg-[var(--color-danger-soft)] text-[var(--color-danger)]"
                : "bg-[var(--color-ok-soft)] text-[var(--ink)]"
            }`}
          >
            {banner.text}
            {banner.code ? <> <bdi dir="ltr" className="font-mono">({banner.code})</bdi></> : null}
          </p>
        ) : null}
        {loadError ? (
          <div className="mt-4 flex items-center gap-3 text-[0.8125rem] text-[var(--color-danger)]" role="alert">
            {t("cap.integrationsTab.loadFailed")}
            <PillButton onClick={() => void load()}>{t("cap.common.tryAgain")}</PillButton>
          </div>
        ) : null}

        {visibleRows.map((r, i) => {
          const server = list?.data.find((d) => d.kind === r.kind);
          const configured = list ? list.configured[r.kind] !== false : true;
          const connected = r.kind === "whatsapp" ? !!whatsapp.data?.channels.whatsapp : server?.status === "active";
          const broken = r.kind !== "whatsapp" && server && server.status !== "active";
          const account = r.kind === "whatsapp" ? whatsapp.data?.channels.phone_masked : server?.external_account;
          const loading = r.kind === "whatsapp" ? !whatsapp.data && !whatsapp.error : !list && !loadError;
          return (
            <SettingsRow
              key={r.kind}
              last={i === visibleRows.length - 1}
              title={
                <span className="flex flex-wrap items-center gap-2">
                  {r.label}
                  {loading ? (
                    <Skeleton w={48} h={14} />
                  ) : broken ? (
                    <Pill tone="danger">
                      {server!.status === "expired" ? t("cap.integrationsTab.expired") : t("cap.integrationsTab.revokedPill")}
                    </Pill>
                  ) : connected ? (
                    server?.expiring ? (
                      <Pill tone="warn">{t("cap.integrationsTab.expiring")}</Pill>
                    ) : (
                      <Pill tone="ok">{t("cap.common.connected")}</Pill>
                    )
                  ) : null}
                </span>
              }
              description={r.scopes}
              extra={
                <>
                  {account && (connected || broken) ? (
                    <p className="mt-1 text-[0.75rem] text-[var(--faint)]">
                      <bdi>{account}</bdi>
                      {server?.last_sync_at ? (
                        <>
                          {" · "}
                          {t.rich("cap.integrationsTab.lastSync", {
                            when: <bdi>{formatDateTime(server.last_sync_at, t.locale)}</bdi>,
                          })}
                        </>
                      ) : null}
                    </p>
                  ) : null}
                  {broken ? (
                    <p className="mt-1.5 flex items-start gap-1.5 text-[0.75rem] leading-5 text-[var(--color-danger)]">
                      <TriangleAlert size={14} className="mt-0.5 shrink-0" />
                      {t("cap.integrationsTab.broken")}
                    </p>
                  ) : null}
                  {!configured ? (
                    <p className="mt-1 text-[0.75rem] text-[var(--muted)]">{t("cap.integrationsTab.notConfigured")}</p>
                  ) : null}
                  {/* A plan without delivery sends nothing to a connected number
                      (notify.ts), and its connect dialog cannot save one. */}
                  {configured && r.kind === "whatsapp" && whatsapp.data && !whatsapp.data.plan.delivery ? (
                    <p className="mt-1 text-[0.75rem] text-[var(--muted)]">{t("cap.whatsapp.errors.plan")}</p>
                  ) : null}
                </>
              }
              control={
                (connected && !broken) || (r.kind === "zoom" && !!server && !zoomAccountConnectionEnabled) ? (
                  <PillButton
                    icon={<Unplug size={14} />}
                    disabled={busy === r.kind}
                    onClick={() => void disconnect(r.kind)}
                  >
                    {busy === r.kind ? t("cap.integrationsTab.disconnecting") : t("cap.common.disconnect")}
                  </PillButton>
                ) : (
                  <PillButton
                    variant="primary"
                    icon={<Link2 size={14} />}
                    disabled={!configured || loading || (r.kind === "zoom" && !zoomAccountConnectionEnabled)}
                    onClick={() => setModal(r.modal)}
                  >
                    {broken ? t("cap.integrationsTab.reconnect") : t("cap.integrationsTab.connect")}
                  </PillButton>
                )
              }
            />
          );
        })}
      </SettingsCard>

      <WhatsappJoinCard />

      <ConnectCalendarModal open={modal === "gcal"} onClose={() => setModal(null)} returnTo="/settings?tab=integrations" />
      <ConnectMicrosoftModal open={modal === "microsoft"} onClose={() => setModal(null)} returnTo="/settings?tab=integrations" />
      <ConnectZoomModal open={modal === "zoom"} onClose={() => setModal(null)} returnTo="/settings?tab=integrations" />
      <ConnectWhatsAppModal
        open={modal === "whatsapp"}
        onClose={() => {
          setModal(null);
          void whatsapp.reload();
        }}
      />
    </>
  );
}
