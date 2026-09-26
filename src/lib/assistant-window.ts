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
export function openAssistantWindow(sessionId: string, onError?: (error: unknown) => void): Window | null {
  let opened: Window | null;
  try {
    opened = window.open(
      assistantWindowPath(sessionId),
      `wiss-assistant-${sessionId}`,
      assistantWindowFeatures(window.screen),
    );
  } catch (error) {
    // Sandboxed browsers and extensions can throw instead of returning null.
    onError?.(error);
    return null;
  }
  try {
    opened?.focus();
  } catch {
    // Focusing can be denied even when the window itself opened successfully.
  }
  return opened;
}

/**
 * The browser's state around an automatic open, for the server log: why a
 * chat link's tab could not open the window on its own. Flags only.
 */
export function reportAssistantWindowAttempt(
  sessionId: string,
  attempt: { stage: string; opened: boolean; error: unknown; activation: boolean | null; beenActive: boolean | null },
) {
  const open = window.open as unknown;
  const body = {
    t: "window_diag",
    stage: attempt.stage,
    opened: attempt.opened,
    error: attempt.error instanceof Error ? attempt.error.name : attempt.error ? typeof attempt.error : null,
    activation: attempt.activation,
    been_active: attempt.beenActive,
    visible: document.visibilityState === "visible",
    focused: document.hasFocus(),
    // An extension that wraps window.open (a pop-up blocker) replaces native code.
    native_open: typeof open === "function" && /\[native code\]/.test(Function.prototype.toString.call(open)),
    pip_api: "documentPictureInPicture" in window,
    history: history.length,
    ms_since_load: Math.round(performance.now()),
    ua: navigator.userAgent,
  };
  void fetch(`/api/v1/sessions/${encodeURIComponent(sessionId)}/assistant/events`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    credentials: "same-origin",
    keepalive: true,
  }).catch(() => {});
}
