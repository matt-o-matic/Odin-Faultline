export type OverlayPlacement = "top" | "bottom";
export type OverlayAlignment = "start" | "center" | "end";

type Rect = Pick<DOMRect, "top" | "right" | "bottom" | "left" | "width" | "height">;

export function calculateOverlayPosition({
  anchor,
  overlay,
  viewport,
  placement,
  alignment,
  gap = 8,
  margin = 8,
}: {
  anchor: Rect;
  overlay: { width: number; height: number };
  viewport: { width: number; height: number };
  placement: OverlayPlacement;
  alignment: OverlayAlignment;
  gap?: number;
  margin?: number;
}) {
  const roomAbove = anchor.top - margin;
  const roomBelow = viewport.height - anchor.bottom - margin;
  const resolvedPlacement = placement === "bottom"
    ? roomBelow < overlay.height + gap && roomAbove > roomBelow ? "top" : "bottom"
    : roomAbove < overlay.height + gap && roomBelow > roomAbove ? "bottom" : "top";
  const desiredLeft = alignment === "start"
    ? anchor.left
    : alignment === "end"
      ? anchor.right - overlay.width
      : anchor.left + (anchor.width - overlay.width) / 2;
  const maximumLeft = Math.max(margin, viewport.width - overlay.width - margin);
  const desiredTop = resolvedPlacement === "bottom"
    ? anchor.bottom + gap
    : anchor.top - overlay.height - gap;
  const maximumTop = Math.max(margin, viewport.height - overlay.height - margin);

  return {
    left: Math.min(Math.max(desiredLeft, margin), maximumLeft),
    top: Math.min(Math.max(desiredTop, margin), maximumTop),
    placement: resolvedPlacement,
  };
}
