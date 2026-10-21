import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { currentPrincipal } from "@/lib/server/auth";
import { env } from "@/lib/server/env";
import { log } from "@/lib/server/log";
import { adminEmailAllowed, parseAdminEmails } from "@/lib/server/admin/access";
import AdminDashboard from "./AdminDashboard";

/**
 * /admin — the platform-admin dashboard. [admin]
 *
 * The first page in the app that authorises in a Server Component: the
 * middleware only sends signed-out visitors to /login; this render checks the
 * ADMIN_EMAILS allowlist and answers 404 to everyone else, so the page does not
 * even admit it exists. The same check runs again inside every /api/v1/admin/*
 * handler — this guard is a courtesy, not the lock.
 */
export const metadata: Metadata = {
  title: "ניהול · Wiss",
  robots: { index: false, follow: false },
};

export const dynamic = "force-dynamic";

export default async function AdminPage() {
  const principal = await currentPrincipal();
  const allowlist = parseAdminEmails(env.adminEmails);
  if (!principal || !adminEmailAllowed(principal.email, allowlist)) {
    // Operator log, not a user message: "why can't I get in" is the first
    // question this page will ever be asked, and the 404 deliberately says
    // nothing. The email names the signed-in account, never the allowlist.
    log.warn("admin: access refused", {
      signed_in: !!principal,
      email: principal?.email ?? null,
      allowlist_size: allowlist.length,
    });
    notFound();
  }
  return <AdminDashboard adminEmail={principal.email} />;
}
