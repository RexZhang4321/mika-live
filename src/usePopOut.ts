import { useCallback, useEffect, useState } from "react";
import { flushSync } from "react-dom";

interface DocumentPictureInPicture {
  requestWindow(options: { width: number; height: number }): Promise<Window>;
}

/**
 * A small window that stays on top of everything else, so Mika can keep you
 * company while you work in the screen you're sharing. While `automatic`,
 * Chrome also opens it by itself when you switch to another tab.
 */
export function usePopOut(size: { width: number; height: number }, automatic: boolean) {
  const api = (globalThis as { documentPictureInPicture?: DocumentPictureInPicture }).documentPictureInPicture;
  const [popped, setPopped] = useState<Window>();

  const open = useCallback(async () => {
    if (!api) return;
    const view = await api.requestWindow(size);
    for (const sheet of document.querySelectorAll("style, link[rel=stylesheet]")) view.document.head.append(sheet.cloneNode(true));
    view.document.title = "Mika";
    // Closing destroys everything still inside the window, including the canvas
    // Mika is drawn on. She has to be back in the page before this handler ends.
    view.addEventListener("pagehide", () => flushSync(() => setPopped(undefined)), { once: true });
    setPopped(view);
  }, [api, size.width, size.height]);

  const close = useCallback(() => popped?.close(), [popped]);

  useEffect(() => {
    if (!api || !automatic) return;
    // Not in TypeScript's list yet.
    const action = "enterpictureinpicture" as MediaSessionAction;
    try {
      navigator.mediaSession.setActionHandler(action, () => void open());
    } catch {
      return; // Older browser: the button still works.
    }
    return () => navigator.mediaSession.setActionHandler(action, null);
  }, [api, automatic, open]);

  useEffect(() => {
    if (!automatic) popped?.close();
  }, [automatic, popped]);

  return { supported: Boolean(api), window: popped, open, close };
}
