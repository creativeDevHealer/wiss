"use client";

import { ConnectZoomModal, ConnectCalendarModal, ConnectMicrosoftModal } from "./connect";
import { ConnectWhatsAppModal, SummaryPrefsModal } from "./delivery";
import { AccountSettingsModal } from "./account";
import { JoinByLinkModal } from "./join";
import { PaywallModal } from "./paywall";
import { InviteTeammatesModal } from "./invite";

/**
 * The app's modals, one module per area (connect, delivery, account, join,
 * paywall), re-exported here so existing imports of "@/components/modals" keep
 * working. Shared pieces (Footer, ScopeNote) live in ./shared.
 */
export {
  ConnectZoomModal,
  ConnectCalendarModal,
  ConnectMicrosoftModal,
  ConnectWhatsAppModal,
  SummaryPrefsModal,
  AccountSettingsModal,
  JoinByLinkModal,
  PaywallModal,
  InviteTeammatesModal,
};

export type ModalKey = "zoom" | "gcal" | "microsoft" | "whatsapp" | "account" | "summary" | "join" | "pricing" | "invite" | null;

export function ModalHost({ modal, onClose }: { modal: ModalKey; onClose: () => void }) {
  return (
    <>
      <ConnectZoomModal open={modal === "zoom"} onClose={onClose} />
      <ConnectCalendarModal open={modal === "gcal"} onClose={onClose} />
      <ConnectMicrosoftModal open={modal === "microsoft"} onClose={onClose} />
      <ConnectWhatsAppModal open={modal === "whatsapp"} onClose={onClose} />
      <AccountSettingsModal open={modal === "account"} onClose={onClose} />
      <SummaryPrefsModal open={modal === "summary"} onClose={onClose} />
      <JoinByLinkModal open={modal === "join"} onClose={onClose} />
      <PaywallModal open={modal === "pricing"} onClose={onClose} />
      <InviteTeammatesModal open={modal === "invite"} onClose={onClose} />
    </>
  );
}
