"use client";

import { use } from "react";
import { PublicMeeting } from "@/components/share/PublicMeeting";

/**
 * A shared meeting, framed in another site. FR-MTG-005
 *
 * The same token, the same view and the same view level as /s/[token], laid
 * out compactly. This route alone may be framed by any origin: next.config.ts
 * gives /embed/* its own frame-ancestors and drops X-Frame-Options here, and
 * nowhere else. It works only while the meeting is on `link` access — the
 * token is the meeting's general link — so turning link access off empties
 * every page it was embedded in at once.
 */
export default function EmbedPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  return <PublicMeeting token={token} compact />;
}
