import React from "react";
import { createRoot } from "react-dom/client";
import { SharingDialog } from "../../src/components/share/ShareDialog";
import { PublicMeeting } from "../../src/components/share/PublicMeeting";
import { I18nProvider } from "../../src/lib/i18n/client";

// Isolated harness entry: the share dialog and the public view, against the
// mocked API in share-dialog.mjs. ?scene picks what is shown.
const params = new URLSearchParams(location.search);
const locale = params.get("locale") === "he" ? "he" : "en";
const scene = params.get("scene") ?? "share";

function App() {
  const [open, setOpen] = React.useState(true);
  if (scene === "public") return <PublicMeeting token="tok_summary_only_0123" />;
  if (scene === "embed-page") return <PublicMeeting token="tok_summary_only_0123" compact />;
  return (
    <div style={{ minHeight: "100dvh", background: "var(--page)" }}>
      <button type="button" onClick={() => setOpen(true)}>
        open
      </button>
      <SharingDialog
        open={open}
        onClose={() => setOpen(false)}
        sessionId="01M4X1D5RZDAYEF6FCGC30ZP03"
        sessionTitle="Q4 pricing review"
        preset={scene === "team" ? "workspace" : undefined}
      />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <I18nProvider locale={locale}>
    <App />
  </I18nProvider>,
);
