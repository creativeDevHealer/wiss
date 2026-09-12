"use client";

import { useCallback, useEffect, useState } from "react";
import { Link2, Settings as SettingsIcon, TriangleAlert, Unplug } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { Pill, SectionCard } from "@/components/ui/primitives";
import { Skeleton } from "@/components/ui/Skeleton";
import { GCalMark, WhatsAppMark, ZoomMark } from "@/components/icons/brands";
import { ConnectCalendarModal, ConnectZoomModal } from "@/components/modals/connect";
import { ConnectWhatsAppModal } from "@/components/modals";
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
 */

interface ServerRow {
  kind: "google_calendar" | "zoom" | "whatsapp";
  external_account: string | null;
  status: "active" | "expired" | "revoked" | "error";
  last_sync_at: string | null;
  last_error: string | null;
  expiring: boolean;
}

interface ListPayload {
  data: ServerRow[];
  configured: { google_calendar: boolean; zoom: boolean; whatsapp: boolean };
}

type Modal = "gcal" | "zoom" | "whatsapp" | null;

export function IntegrationsTab() {
  const t = useT();
  const { integrations, refresh } = useStore();
  const [list, setList] = useState<ListPayload | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [modal, setModal] = useState<Modal>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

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
      });
    }
    // Read once, from the URL the callback landed on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function disconnect(kind: "google_calendar" | "zoom" | "whatsapp") {
    if (!window.confirm(t("cap.integrationsTab.confirmDisconnect"))) return;
    setBusy(kind);
    setBanner(null);
    try {
      const res = await api<{ revocation?: string }>(`/integrations/${kind}`, { method: "DELETE" });
      setBanner({
        tone: "ok",
        text: res.revocation === "pending" ? t("cap.integrationsTab.revocationPending") : t("cap.integrationsTab.revoked"),
      });
      await Promise.all([load(), refresh()]);
    } catch {
      setBanner({ tone: "error", text: t("cap.integrationsTab.disconnectFailed") });
    } finally {
      setBusy(null);
    }
  }

  const rows: {
    kind: "google_calendar" | "zoom" | "whatsapp";
    label: string;
    icon: React.ReactNode;
    scopes: string;
    modal: Exclude<Modal, null>;
  }[] = [
    {
      kind: "google_calendar",
      label: t("cap.rail.gcal"),
      icon: <GCalMark size={19} />,
      scopes: t("cap.integrationsTab.scopes.google_calendar"),
      modal: "gcal",
    },
    {
      kind: "zoom",
      label: t("cap.rail.zoom"),
      icon: <ZoomMark size={19} />,
      scopes: t("cap.integrationsTab.scopes.zoom"),
      modal: "zoom",
    },
    {
      kind: "whatsapp",
      label: t("cap.rail.whatsapp"),
      icon: <WhatsAppMark size={19} />,
      scopes: t("cap.integrationsTab.scopes.whatsapp"),
      modal: "whatsapp",
    },
  ];

  return (
    <>
      <SectionCard
        icon={<SettingsIcon size={17} />}
        title={t("cap.integrationsTab.title")}
        subtitle={t("cap.integrationsTab.subtitle")}
      >
        {banner ? (
          <p
            role={banner.tone === "error" ? "alert" : "status"}
            className={`mx-6 mb-3 rounded-xl px-3.5 py-2.5 text-[0.8125rem] leading-5 ${
              banner.tone === "error"
                ? "bg-[var(--color-danger-soft)] text-[var(--color-danger)]"
                : "bg-[var(--color-ok-soft)] text-[var(--ink)]"
            }`}
          >
            {banner.text}
          </p>
        ) : null}
        {loadError ? (
          <div className="mx-6 mb-3 flex items-center gap-3 text-[0.8125rem] text-[var(--color-danger)]" role="alert">
            {t("cap.integrationsTab.loadFailed")}
            <Button size="sm" variant="secondary" onClick={() => void load()}>
              {t("cap.common.tryAgain")}
            </Button>
          </div>
        ) : null}

        <div className="border-t border-[var(--line)]">
          {rows.map((r, i) => {
            const server = list?.data.find((d) => d.kind === r.kind);
            const configured = list ? list.configured[r.kind] !== false : true;
            const connected = r.kind === "whatsapp" ? integrations.whatsapp.connected : server?.status === "active";
            const broken = r.kind !== "whatsapp" && server && server.status !== "active";
            const account = r.kind === "whatsapp" ? integrations.whatsapp.account : server?.external_account;
            const loading = !list && !loadError && r.kind !== "whatsapp";
            return (
              <div
                key={r.kind}
                className={`flex items-start gap-4 px-6 py-4 ${i === rows.length - 1 ? "" : "border-b border-[var(--line)]"}`}
              >
                <span className="mt-0.5 shrink-0">{r.icon}</span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[0.9rem] font-semibold text-[var(--ink)]">{r.label}</span>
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
                  </div>
                  <p className="mt-0.5 text-[0.8125rem] leading-5 text-[var(--muted)]">{r.scopes}</p>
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
                    <p className="mt-1.5 flex items-start gap-1.5 text-[0.8125rem] leading-5 text-[var(--color-danger)]">
                      <TriangleAlert size={14} className="mt-0.5 shrink-0" />
                      {t("cap.integrationsTab.broken")}
                    </p>
                  ) : null}
                  {!configured ? (
                    <p className="mt-1 text-[0.75rem] text-[var(--muted)]">{t("cap.integrationsTab.notConfigured")}</p>
                  ) : null}
                </div>
                {connected && !broken ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<Unplug size={13} />}
                    disabled={busy === r.kind}
                    onClick={() => void disconnect(r.kind)}
                  >
                    {busy === r.kind ? t("cap.integrationsTab.disconnecting") : t("cap.common.disconnect")}
                  </Button>
                ) : (
                  <Button size="sm" icon={<Link2 size={13} />} disabled={!configured || loading} onClick={() => setModal(r.modal)}>
                    {broken ? t("cap.integrationsTab.reconnect") : t("cap.integrationsTab.connect")}
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      </SectionCard>

      <ConnectCalendarModal open={modal === "gcal"} onClose={() => setModal(null)} returnTo="/settings?tab=integrations" />
      <ConnectZoomModal open={modal === "zoom"} onClose={() => setModal(null)} returnTo="/settings?tab=integrations" />
      <ConnectWhatsAppModal open={modal === "whatsapp"} onClose={() => setModal(null)} />
    </>
  );
}
