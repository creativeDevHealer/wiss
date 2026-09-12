import type { ReactNode } from "react";

/**
 * The dashboard is the one application page without a page header of its own,
 * so its <main> lives here. The shell around it — navigation, top bar, rail,
 * footer — is mounted for every signed-in page by AppChrome in the root layout
 * (NFR-013), and persists across navigations, so this route's loading state
 * (loading.tsx) still renders inside the real shell.
 */
export default function DashboardLayout({ children }: { children: ReactNode }) {
  return (
    <main id="main" tabIndex={-1} className="h-full outline-none">
      {children}
    </main>
  );
}
