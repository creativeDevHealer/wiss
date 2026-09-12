"use client";

import { useT } from "@/lib/i18n/client";
import type { TKey, Vars } from "@/lib/i18n/translate";

/**
 * One translated string, as a component (C22).
 *
 * For markup that must stay hook-free because a Server Component renders it —
 * the skeletons behind route-level loading.tsx files — yet still speaks the
 * interface language. Being a client component, it reads the locale from the
 * provider the root layout mounts, on the server render and the client alike.
 */
export function T({ k, vars }: { k: TKey; vars?: Vars }) {
  const t = useT();
  return <>{t(k, vars)}</>;
}
