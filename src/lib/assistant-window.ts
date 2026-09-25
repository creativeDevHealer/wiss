export const ASSISTANT_WINDOW_SIZE = { width: 560, height: 460 };
export const ASSISTANT_WINDOW_READY = "wiss-assistant-ready";

export function assistantWindowPath(sessionId: string) {
  return `/live/${encodeURIComponent(sessionId)}/float?window=1`;
}

export function assistantWindowFeatures(screen: {
  availWidth: number;
  availHeight: number;
  availLeft?: number;
  availTop?: number;
}) {
  const width = Math.min(ASSISTANT_WINDOW_SIZE.width, screen.availWidth);
  const height = Math.min(ASSISTANT_WINDOW_SIZE.height, screen.availHeight);
  const left = (screen.availLeft ?? 0) + Math.max(0, screen.availWidth - width - 24);
  const top = (screen.availTop ?? 0) + Math.min(72, Math.max(0, screen.availHeight - height));
  return `popup=yes,width=${width},height=${height},left=${left},top=${top},resizable=yes,scrollbars=yes`;
}

/** Must also be callable directly from a click when the automatic launch is blocked. */
export function openAssistantWindow(sessionId: string): Window | null {
  let opened: Window | null;
  try {
    opened = window.open(
      assistantWindowPath(sessionId),
      `wiss-assistant-${sessionId}`,
      assistantWindowFeatures(window.screen),
    );
  } catch {
    // Sandboxed browsers and extensions can throw instead of returning null.
    return null;
  }
  try {
    opened?.focus();
  } catch {
    // Focusing can be denied even when the window itself opened successfully.
  }
  return opened;
}
