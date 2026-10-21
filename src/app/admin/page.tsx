import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { currentPrincipal } from "@/lib/server/auth";
import { env } from "@/lib/server/env";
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
  if (!principal || !adminEmailAllowed(principal.email, parseAdminEmails(env.adminEmails))) {
    notFound();
  }
  return <AdminDashboard adminEmail={principal.email} />;
}
