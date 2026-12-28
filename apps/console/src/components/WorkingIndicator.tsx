import { LoaderCircle } from "lucide-react";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { apiActivity } from "../api-activity.js";
import { OverlayPortal } from "./overlays.js";
import "../working-indicator.css";

export function WorkingIndicator() {
  const { visible, blocking } = useSyncExternalStore(apiActivity.subscribe, apiActivity.getSnapshot, apiActivity.getSnapshot);
  const layer = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!blocking) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const overflow = document.body.style.overflow;
    const inert = new Map<HTMLElement, boolean>();
    const blockBackground = () => {
      for (const element of document.body.children) {
        if (!(element instanceof HTMLElement) || element === layer.current || inert.has(element)) continue;
        inert.set(element, element.inert);
        element.inert = true;
      }
    };
    blockBackground();
    const observer = new MutationObserver(blockBackground);
    observer.observe(document.body, { childList: true });
    document.body.style.overflow = "hidden";
    cancel.current?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== "Tab" && event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.key === "Escape") apiActivity.cancel();
      else cancel.current?.focus();
    };
    const focus = (event: FocusEvent) => {
      if (event.target instanceof Node && !layer.current?.contains(event.target)) cancel.current?.focus();
    };
    document.addEventListener("keydown", keydown, true);
    document.addEventListener("focusin", focus, true);
    return () => {
      observer.disconnect();
      document.removeEventListener("keydown", keydown, true);
      document.removeEventListener("focusin", focus, true);
      for (const [element, wasInert] of inert) element.inert = wasInert;
      document.body.style.overflow = overflow;
      if (previous?.isConnected) previous.focus();
    };
  }, [blocking]);
  if (!visible) return null;
  return <OverlayPortal>
    {blocking ? <div ref={layer} className="working-layer">
      <section className="working-dialog" role="dialog" aria-modal="true" aria-label="Working...">
        <div className="working-message" role="status"><LoaderCircle aria-hidden="true" size={18} /><h2>Working...</h2></div>
        <div className="dialog-actions"><button ref={cancel} className="button secondary" onClick={apiActivity.cancel}>Cancel</button></div>
      </section>
    </div> : <div className="working-banner working-message" role="status"><LoaderCircle aria-hidden="true" size={16} />Working...</div>}
  </OverlayPortal>;
}
