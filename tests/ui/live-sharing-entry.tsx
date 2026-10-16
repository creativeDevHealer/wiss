import React, { Suspense } from "react";
import { createRoot } from "react-dom/client";
import { I18nProvider } from "../../src/lib/i18n/client";
import { PublicMeeting } from "../../src/components/share/PublicMeeting";
import MeetingPage from "../../src/app/meetings/[id]/page";

const query = new URLSearchParams(location.search);
const params = Promise.resolve({ id: "meeting-ui-test" });
createRoot(document.getElementById("root")!).render(
  <I18nProvider locale={query.get("locale") === "he" ? "he" : "en"}>
    <Suspense fallback={null}>
      {query.get("mode") === "invited" ? <MeetingPage params={params} />
        : <PublicMeeting token="shared-live-meeting-token" compact={query.get("mode") === "embed"} />}
    </Suspense>
  </I18nProvider>,
);
