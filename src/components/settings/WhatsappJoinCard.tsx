"use client";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/store";
import { useT } from "@/lib/i18n/client";
import { useRecordingConsent } from "@/components/capture/ConsentDialog";
import { PillButton, SettingsCard } from "@/components/settings/ui";

type Connection = {available:boolean;connected:boolean;phone_masked:string|null;current_workspace:boolean;chat_url:string};
export function WhatsappJoinCard() {
  const t = useT();
  const he = t.locale === "he";
  const consent = useRecordingConsent();
  const [state,setState] = useState<Connection|null>(null);
  const [link,setLink] = useState<string|null>(null);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState(false);
  const load = useCallback(async()=>{
    try {setState(await api<Connection>("/integrations/whatsapp-join"));setError(false);}
    catch {setError(true);}
  },[]);
  useEffect(()=>{
    void load();
    const focus = ()=>void load();
    window.addEventListener("focus",focus);
    return ()=>window.removeEventListener("focus",focus);
  },[load]);
  async function connect() {
    if (!(await consent.ensure())) return;
    setBusy(true);setError(false);
    try {
      const result = await api<{connect_url:string}>("/integrations/whatsapp-join",{method:"POST"});
      setLink(result.connect_url);
    } catch(err) {if(!(await consent.handleError(err))) setError(true);}
    finally {setBusy(false);}
  }
  async function disconnect() {
    setBusy(true);setError(false);
    try {await api("/integrations/whatsapp-join",{method:"DELETE"});setLink(null);await load();}
    catch {setError(true);}
    finally {setBusy(false);}
  }
  if (state && !state.available) return null;
  const connected = state?.connected && state.current_workspace;
  return <SettingsCard title={he ? "צירוף בוט דרך WhatsApp" : "Invite Wiss from WhatsApp"}
    subtitle={he ? "מחברים את המספר שלכם פעם אחת, ואז שולחים לוויס קישור לפגישה בוואטסאפ." : "Send a Zoom, Meet or Teams link to invite Wiss. Open the assistant from its reply, where included in your plan."}>
    <ol className="mt-3 list-inside list-decimal space-y-1 text-sm text-[var(--muted)]">
      <li>{he ? "לוחצים על חיבור ושולחים את ההודעה המוכנה בוואטסאפ." : "Connect, then send the prepared message in WhatsApp."}</li>
      <li>{he ? "אחרי אישור החיבור, שולחים באותה שיחה קישור ל־Zoom, Meet או Teams." : "After confirmation, send a Zoom, Meet or Teams link in the same chat."}</li>
      <li>{he ? "הבוט מצטרף מיד. אם יש חדר המתנה, מאשרים לו להיכנס." : "Wiss joins immediately. Admit the bot if there is a waiting room."}</li>
    </ol>
    <div className="mt-4 flex flex-wrap items-center gap-3 text-sm">
      {connected ? <>
        <span>{he ? "מחובר" : "Connected"} · <bdi>{state.phone_masked}</bdi></span>
        <a className="font-medium text-[var(--color-primary)] underline underline-offset-4" href={state.chat_url} target="_blank" rel="noopener noreferrer">{he ? "שליחת קישור לפגישה" : "Send a meeting link"}</a>
        <PillButton disabled={busy} onClick={()=>void disconnect()}>{he ? "ניתוק" : "Disconnect"}</PillButton>
      </> : link ? <>
        <a className="font-medium text-[var(--color-primary)] underline underline-offset-4" href={link} target="_blank" rel="noopener noreferrer">{he ? "שליחת הודעת החיבור בוואטסאפ" : "Send the connection message in WhatsApp"}</a>
        <PillButton disabled={busy} onClick={()=>void load()}>{he ? "שלחתי, בדוק חיבור" : "I've sent it — check connection"}</PillButton>
      </> : <PillButton disabled={busy || !state} onClick={()=>void connect()}>{busy ? (he ? "מכין חיבור…" : "Preparing…") : (he ? "חיבור לוואטסאפ" : "Connect WhatsApp")}</PillButton>}
    </div>
    {error ? <p role="alert" className="mt-3 text-sm text-[var(--color-danger)]">{he ? "לא ניתן להשלים כרגע. נסו שוב." : "Unable to complete this now. Please try again."}</p> : null}
    {consent.dialog}
  </SettingsCard>;
}
