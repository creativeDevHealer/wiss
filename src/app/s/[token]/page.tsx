"use client";

import { use } from "react";
import { PublicMeeting } from "@/components/share/PublicMeeting";

/**
 * The read-only view behind a public share link. FR-MTG-005, FR-MTG-007.
 * The view itself is shared with the embed (/embed/[token]); see PublicMeeting.
 */
export default function PublicSharePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  return <PublicMeeting token={token} />;
}
