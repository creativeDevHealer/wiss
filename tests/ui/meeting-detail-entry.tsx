import React, { Suspense } from "react";
import { createRoot } from "react-dom/client";
import MeetingPage from "../../src/app/meetings/[id]/page";
import { I18nProvider } from "../../src/lib/i18n/client";

const params = Promise.resolve({ id: "meeting-ui-test" });
const locale = new URLSearchParams(location.search).get("locale") === "he" ? "he" : "en";
createRoot(document.getElementById("root")!).render(
  <I18nProvider locale={locale}><Suspense fallback={null}><MeetingPage params={params} /></Suspense></I18nProvider>,
);
