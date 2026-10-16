import React from "react";
import { createRoot } from "react-dom/client";
import { I18nProvider } from "../../src/lib/i18n/client";
import { NavSidebar } from "../../src/components/shell/NavSidebar";

const locale = new URLSearchParams(location.search).get("locale") === "he" ? "he" : "en";
createRoot(document.getElementById("root")!).render(
  <I18nProvider locale={locale}>
    <aside style={{ width: 240, maxWidth: "100%", height: "100vh" }}><NavSidebar /></aside>
  </I18nProvider>,
);
