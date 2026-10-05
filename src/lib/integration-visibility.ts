/** Zoom account OAuth is deferred for launch; calendar-discovered Zoom meetings remain supported. */
export const zoomAccountConnectionEnabled =
  process.env.NEXT_PUBLIC_ZOOM_ACCOUNT_CONNECTION_ENABLED === "true";

/** Keep existing connections visible in Settings so users can manage/revoke them. */
export function showIntegration(kind: string, hasExistingConnection = false): boolean {
  return kind !== "zoom" || zoomAccountConnectionEnabled || hasExistingConnection;
}
