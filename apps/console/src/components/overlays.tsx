import {
  Children,
  cloneElement,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type FocusEventHandler,
  type MouseEventHandler,
  type PointerEventHandler,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  calculateOverlayPosition,
  type OverlayAlignment,
  type OverlayPlacement,
} from "./overlay-position.js";

export function OverlayPortal({ children }: { children: ReactNode }) {
  return typeof document === "undefined" ? null : createPortal(children, document.body);
}

type AnchorProps = {
  ref?: Ref<HTMLElement>;
  onPointerEnter?: PointerEventHandler<HTMLElement>;
  onPointerLeave?: PointerEventHandler<HTMLElement>;
  onFocus?: FocusEventHandler<HTMLElement>;
  onBlur?: FocusEventHandler<HTMLElement>;
  onClick?: MouseEventHandler<HTMLElement>;
  "aria-describedby"?: string;
  "aria-expanded"?: boolean;
  "aria-haspopup"?: "dialog";
  "aria-controls"?: string;
};

function assignRef(ref: Ref<HTMLElement> | undefined, value: HTMLElement | null) {
  if (typeof ref === "function") ref(value);
  else if (ref) ref.current = value;
}

function useAnchoredPosition({
  open,
  anchorRef,
  overlayRef,
  placement,
  alignment,
}: {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  overlayRef: RefObject<HTMLElement | null>;
  placement: OverlayPlacement;
  alignment: OverlayAlignment;
}) {
  const [position, setPosition] = useState<CSSProperties>();

  useLayoutEffect(() => {
    if (!open) {
      setPosition(undefined);
      return;
    }

    const update = () => {
      const anchor = anchorRef.current;
      const overlay = overlayRef.current;
      if (!anchor || !overlay) return;
      const next = calculateOverlayPosition({
        anchor: anchor.getBoundingClientRect(),
        overlay: overlay.getBoundingClientRect(),
        viewport: { width: window.innerWidth, height: window.innerHeight },
        placement,
        alignment,
      });
      setPosition({ left: next.left, top: next.top });
    };

    update();
    const resizeObserver = new ResizeObserver(update);
    if (anchorRef.current) resizeObserver.observe(anchorRef.current);
    if (overlayRef.current) resizeObserver.observe(overlayRef.current);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      resizeObserver.disconnect();
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [alignment, anchorRef, open, overlayRef, placement]);

  return position;
}

export function Tooltip({
  content,
  placement = "top",
  children,
}: {
  content: ReactNode;
  placement?: OverlayPlacement;
  children: ReactElement<AnchorProps>;
}) {
  const tooltipId = useId();
  const anchorRef = useRef<HTMLElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const open = hovered || focused;
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && anchorRef.current?.contains(target)) return;
      setHovered(false);
      setFocused(false);
    };
    document.addEventListener("focusin", dismiss);
    document.addEventListener("pointerdown", dismiss);
    return () => {
      document.removeEventListener("focusin", dismiss);
      document.removeEventListener("pointerdown", dismiss);
    };
  }, [open]);
  const position = useAnchoredPosition({
    open,
    anchorRef,
    overlayRef: tooltipRef,
    placement,
    alignment: "center",
  });
  const child = Children.only(children);
  const childProps = child.props;

  return (
    <>
      {cloneElement(child, {
        ref: (node: HTMLElement | null) => {
          anchorRef.current = node;
          assignRef(childProps.ref, node);
        },
        onPointerEnter: (event) => {
          childProps.onPointerEnter?.(event);
          setHovered(true);
        },
        onPointerLeave: (event) => {
          childProps.onPointerLeave?.(event);
          setHovered(false);
        },
        onFocus: (event) => {
          childProps.onFocus?.(event);
          setFocused(true);
        },
        onBlur: (event) => {
          childProps.onBlur?.(event);
          setFocused(false);
        },
        "aria-describedby": open
          ? [childProps["aria-describedby"], tooltipId].filter(Boolean).join(" ")
          : childProps["aria-describedby"],
      })}
      {open && (
        <OverlayPortal>
          <div
            ref={tooltipRef}
            id={tooltipId}
            className="portal-tooltip"
            role="tooltip"
            style={{ ...position, visibility: position ? "visible" : "hidden" }}
          >
            {content}
          </div>
        </OverlayPortal>
      )}
    </>
  );
}

export function Popover({
  open,
  onOpenChange,
  trigger,
  label,
  className,
  placement = "bottom",
  alignment = "end",
  children,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  trigger: ReactElement<AnchorProps>;
  label: string;
  className?: string;
  placement?: OverlayPlacement;
  alignment?: OverlayAlignment;
  children: ReactNode;
}) {
  const popoverId = useId();
  const anchorRef = useRef<HTMLElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const position = useAnchoredPosition({
    open,
    anchorRef,
    overlayRef: popoverRef,
    placement,
    alignment,
  });
  const child = Children.only(trigger);
  const childProps = child.props;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (!anchorRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        onOpenChange(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onOpenChange(false);
      anchorRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onOpenChange, open]);

  return (
    <>
      {cloneElement(child, {
        ref: (node: HTMLElement | null) => {
          anchorRef.current = node;
          assignRef(childProps.ref, node);
        },
        onClick: (event) => {
          childProps.onClick?.(event);
          if (!event.defaultPrevented) onOpenChange(!open);
        },
        "aria-expanded": open,
        "aria-haspopup": "dialog",
        "aria-controls": popoverId,
      })}
      {open && (
        <OverlayPortal>
          <div
            ref={popoverRef}
            id={popoverId}
            className={`portal-popover${className ? ` ${className}` : ""}`}
            role="dialog"
            aria-label={label}
            style={{ ...position, visibility: position ? "visible" : "hidden" }}
          >
            {children}
          </div>
        </OverlayPortal>
      )}
    </>
  );
}

export function Toast({ children }: { children: ReactNode }) {
  return (
    <OverlayPortal>
      <div className="toast" role="status">{children}</div>
    </OverlayPortal>
  );
}
