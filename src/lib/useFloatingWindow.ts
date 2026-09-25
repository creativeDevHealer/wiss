"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * A small always-on-top window for the live assistant, over the meeting.
 *
 * Document Picture-in-Picture (Chromium 116+) opens a real window that stays in
 * front of every other one — including the Zoom or Meet tab the user is
 * actually looking at — and whose document this page owns. The page hands over
 * a node it already renders into, and that node moves: the component inside is
 * not remounted, so its stream, its suggestions and the transcript it reads
 * carry over, and moving the node back loses nothing either.
 *
 * Browsers without it get `supported: false`; the live page opens an ordinary
 * popup of /live/[id]/float instead, which sits beside the meeting rather than
 * above it.
 */

interface DocumentPictureInPicture {
  requestWindow(options?: { width?: number; height?: number }): Promise<Window>;
  readonly window: Window | null;
}

declare global {
  interface Window {
    documentPictureInPicture?: DocumentPictureInPicture;
  }
}

/**
 * The floating window starts as an empty document. It gets this page's
 * stylesheets, language, direction, typeface class and theme, and a base URL
 * so the font files and images those stylesheets name still resolve.
 */
function mirrorDocument(from: Document, to: Document, title: string) {
  const base = to.createElement("base");
  base.href = from.baseURI;
  to.head.appendChild(base);

  for (const sheet of Array.from(from.styleSheets)) {
    try {
      const style = to.createElement("style");
      style.textContent = Array.from(sheet.cssRules)
        .map((rule) => rule.cssText)
        .join("\n");
      to.head.appendChild(style);
    } catch {
      // A cross-origin sheet's rules cannot be read; link it instead.
      if (sheet.href) {
        const link = to.createElement("link");
        link.rel = "stylesheet";
        link.href = sheet.href;
        to.head.appendChild(link);
      }
    }
  }

  const root = to.documentElement;
  root.lang = from.documentElement.lang;
  root.dir = from.documentElement.dir;
  root.className = from.documentElement.className;
  const theme = from.documentElement.getAttribute("data-theme");
  if (theme) root.setAttribute("data-theme", theme);
  to.body.className = from.body.className;
  to.title = title;
}

export function useFloatingWindow() {
  const [win, setWin] = useState<Window | null>(null);
  // Read after mount: the server render cannot know, and guessing would
  // mismatch hydration.
  const [supported, setSupported] = useState(false);
  useEffect(() => setSupported(!!window.documentPictureInPicture), []);

  /**
   * Must run inside a click: the browser only opens it for a user gesture.
   * `content` is moved into the window, not copied.
   */
  const open = useCallback(async (options: { width: number; height: number; title: string; content: HTMLElement }) => {
    const api = window.documentPictureInPicture;
    if (!api) return null;
    if (api.window) {
      api.window.document.body.append(options.content);
      try {
        api.window.focus();
      } catch {
        // A focus restriction must not create a second assistant window.
      }
      setWin(api.window);
      return api.window;
    }
    const pip = await api.requestWindow({ width: options.width, height: options.height });
    try {
      mirrorDocument(document, pip.document, options.title);
      pip.document.body.append(options.content);
    } catch (error) {
      pip.close();
      throw error;
    }
    // Closed from its own title bar, or by the browser: the page takes the
    // assistant back.
    pip.addEventListener("pagehide", () => setWin(null), { once: true });
    setWin(pip);
    return pip;
  }, []);

  const close = useCallback(() => {
    window.documentPictureInPicture?.window?.close();
    setWin(null);
  }, []);

  // Leaving the live page takes its floating window with it.
  useEffect(() => () => window.documentPictureInPicture?.window?.close(), []);

  return { supported, win, open, close };
}
