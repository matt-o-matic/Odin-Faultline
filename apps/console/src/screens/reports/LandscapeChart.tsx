import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { Vector3 } from "three";
import { formatTick, niceTicks, type EffortShape } from "./landscape-format.js";
import { axis, half, LandscapeScene, toWorld, type LandscapeView, type SceneLayout } from "./landscape-scene.js";

/** x runs along the floor's long edge, y is vertical and z runs along the floor's short edge. */
type Axis = "x" | "y" | "z";
interface Overlay { id: string; axis: Axis; text: string; fraction: number; title?: boolean }
interface Hover { key: string; x: number; y: number }

export interface ChartAxis {
  /** Full title, then a short title for narrow charts. */
  titles: [string, string];
  format: "complexity" | "cost" | "followUps";
  tickTarget?: number;
  /** Base-10 log scale for strictly positive, skewed values. */
  log?: boolean;
}
export interface ChartPoint {
  key: string;
  x: number; y: number; z: number;
  color: string;
  shape: EffortShape;
  /** Labelled points get an HTML label button; detail points are small, unlabelled task markers. */
  label?: { content: ReactNode; ariaLabel: string };
  detail?: boolean;
}

/** Ticks and a value → [0, 1] mapping. Log axes span whole decades, with 2 and 5 marks when only one or two decades show. */
export function axisScale(values: number[], axis: ChartAxis): { ticks: number[]; fraction(value: number): number } {
  if (axis.log) {
    const positive = values.filter((value) => value > 0);
    const low = Math.floor(Math.log10(positive.length ? Math.min(...positive) : 1));
    const high = Math.max(low + 1, Math.ceil(Math.log10(positive.length ? Math.max(...positive) : 10)));
    const steps = high - low <= 2 ? [1, 2, 5] : [1];
    const ticks = Array.from({ length: high - low + 1 }, (_, index) => 10 ** (low + index)).flatMap((decade) => steps.map((step) => decade * step)).filter((value) => value <= 10 ** high);
    return { ticks, fraction: (value) => value > 0 ? Math.max(0, (Math.log10(value) - low) / (high - low)) : 0 };
  }
  const ticks = niceTicks(Math.max(...values), axis.tickTarget);
  return { ticks, fraction: (value) => value / ticks.at(-1)! };
}

/** World fraction for a data fraction: by default size grows toward -X and cost grows down from the ceiling. */
const place = (fraction: number, flip: boolean) => flip ? 1 - fraction : fraction;

/** Tick and title anchors on the box edges nearest the viewer, with an outward offset in world units. */
function overlayAnchor(overlay: Overlay, { nearZ, sideX, nearX }: SceneLayout, view: LandscapeView, flip: { x: boolean; y: boolean }): { base: Vector3; offset: Vector3 } | undefined {
  if ((view === "front" && overlay.axis === "z") || (view === "top" && overlay.axis === "y")) return undefined;
  const sz = Math.sign(nearZ), sx = Math.sign(sideX), nx = Math.sign(nearX), f = overlay.fraction;
  if (overlay.axis === "x") return overlay.title
    ? { base: new Vector3(0, -half.y, nearZ), offset: new Vector3(0, -0.85, sz * 1.15) }
    : { base: new Vector3(axis.x(place(f, flip.x)), -half.y, nearZ), offset: new Vector3(0, -0.28, sz * 0.4) };
  if (overlay.axis === "y") return overlay.title
    ? { base: new Vector3(sideX, half.y, nearZ), offset: new Vector3(0, 0.5, 0) }
    : { base: new Vector3(sideX, axis.y(place(f, flip.y)), nearZ), offset: new Vector3(sx * 0.3, 0, sz * 0.3) };
  // The z axis runs along the near floor edge opposite the y axis, where the view is open.
  return overlay.title
    ? { base: new Vector3(nearX, -half.y, -nearZ), offset: new Vector3(nx * 0.3, 0.55, -sz * 0.5) }
    : { base: new Vector3(nearX, -half.y, axis.z(f)), offset: new Vector3(nx * 0.38, -0.2, 0) };
}

/** Align a label away from its anchor along the dominant screen direction of the offset. */
function alignment(dx: number, dy: number) {
  const horizontal = Math.abs(dx) > Math.abs(dy) * 1.2;
  return { x: horizontal ? (dx < 0 ? -100 : 0) : -50, y: horizontal ? -50 : dy < 0 ? -100 : 0 };
}

export function useTheme() {
  const read = () => document.documentElement.dataset.theme === "light" ? "light" as const : "dark" as const;
  const [theme, setTheme] = useState(read);
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(read()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);
  return theme;
}

/**
 * The shared Three.js report chart: three linear axes from zero, HTML ticks and point labels placed around the box,
 * hover cards and flat front/top views. Callers own the data, colors, card content and legend.
 */
export function LandscapeChart({ points, axes, flip = { x: false, y: false }, title, subtitle, viewLabels, ariaLabel, ideal, path, emphasized, card, onSelect, children }: {
  points: ChartPoint[];
  axes: Record<Axis, ChartAxis>;
  flip?: { x: boolean; y: boolean };
  title: string;
  subtitle: string;
  /** Button labels for the front (x × y) and top (x × z) flat views. */
  viewLabels: { front: string; top: string };
  ariaLabel: string;
  /** Marks the large-x, zero-y, zero-z corner. */
  ideal?: boolean;
  /** Keys of points joined, in order, by a line. */
  path?: { keys: string[]; color: string };
  /** When set, labelled points outside the set fade. */
  emphasized?: Set<string>;
  card(key: string): ReactNode;
  onSelect(key: string): void;
  /** Legend and notes rendered below the chart. */
  children?: ReactNode;
}) {
  const theme = useTheme();
  const stage = useRef<HTMLDivElement>(null);
  const canvasHost = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<LandscapeScene | null>(null);
  const labelRefs = useRef(new Map<string, HTMLButtonElement>());
  const labelSizes = useRef(new Map<string, { width: number; height: number }>());
  const overlayRefs = useRef(new Map<string, HTMLSpanElement>());
  const idealRef = useRef<HTMLSpanElement>(null);
  const overlaySizes = useRef(new Map<string, { width: number; height: number }>());
  const press = useRef<{ x: number; y: number } | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<LandscapeView>("3d");
  const [hover, setHover] = useState<Hover>();
  const [unsupported, setUnsupported] = useState(false);
  const [width, setWidth] = useState(0);
  const hoverKey = useRef<string | undefined>(undefined);
  hoverKey.current = hover?.key;
  const idealCorner = useMemo(() => toWorld(place(1, flip.x), place(0, flip.y), 0), [flip.x, flip.y]);
  const labelled = useMemo(() => points.filter((point) => point.label), [points]);
  const instructionsId = `${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-instructions`;

  const scales = useMemo(() => ({
    x: axisScale(points.map((point) => point.x), axes.x),
    y: axisScale(points.map((point) => point.y), axes.y),
    z: axisScale(points.map((point) => point.z), axes.z),
  }), [points, axes]);
  const overlays = useMemo((): Overlay[] => (["x", "y", "z"] as Axis[]).flatMap((key) => {
    const { ticks, fraction } = scales[key];
    // The z zero tick shares the front corner with the x zero tick.
    return [...ticks.filter((value) => key !== "z" || value > 0).map((value) => ({ id: `${key}-${value}`, axis: key, text: formatTick(value, axes[key].format), fraction: fraction(value) })),
      { id: `${key}-title`, axis: key, text: axes[key].titles[width && width < 560 ? 1 : 0], fraction: 0.5, title: true }];
  }), [scales, axes, width]);
  const keys = useMemo(() => new Set(points.map((point) => point.key)), [points]);

  const onFrame = useRef<(scene: LandscapeScene) => void>(() => undefined);
  onFrame.current = (scene) => {
    const layout = scene.layout();
    const bounds = { width: stage.current?.clientWidth ?? 0, height: stage.current?.clientHeight ?? 0 };
    // Axis text is placed first and reserved so point labels never sit on top of it.
    const reserved: Array<{ left: number; top: number; right: number; bottom: number }> = [];
    for (const overlay of overlays) {
      const element = overlayRefs.current.get(overlay.id);
      if (!element) continue;
      const anchor = overlayAnchor(overlay, layout, scene.view, flip);
      element.hidden = !anchor;
      if (!anchor) continue;
      const from = scene.project(anchor.base), to = scene.project(anchor.base.clone().add(anchor.offset));
      const align = alignment(to.x - from.x, to.y - from.y);
      const cached = overlaySizes.current.get(overlay.id);
      const { width: w, height: h } = cached?.width ? cached : { width: element.offsetWidth, height: element.offsetHeight };
      if (!cached?.width) overlaySizes.current.set(overlay.id, { width: w, height: h });
      const left = Math.max(2, Math.min(to.x + align.x / 100 * w, bounds.width - w - 2)), top = Math.max(2, Math.min(to.y + align.y / 100 * h, bounds.height - h - 2));
      element.style.transform = `translate(${left}px, ${top}px)`;
      reserved.push({ left, top, right: left + w, bottom: top + h });
    }
    const corner = scene.project(idealCorner);
    if (idealRef.current) {
      idealRef.current.style.transform = `translate(${corner.x - 6}px, ${corner.y - 6}px)`;
      reserved.push({ left: corner.x - 6, top: corner.y - 6, right: corner.x - 6 + idealRef.current.offsetWidth, bottom: corner.y - 6 + idealRef.current.offsetHeight });
    }
    // Nearest labels choose first: above, below, right, then left of the marker, avoiding markers and earlier labels.
    // A label with no free position fades until its point is hovered or focused.
    const entries = labelled.flatMap((point) => {
      const position = scene.pointPosition(point.key);
      if (!position) return [];
      const at = scene.project(position);
      return [{ point, at, radius: Math.max(7, at.y - scene.project(position.clone().setY(position.y + 0.34)).y) }];
    });
    const placed = entries.map(({ at, radius }) => ({ left: at.x - radius, top: at.y - radius, right: at.x + radius, bottom: at.y + radius }));
    placed.push(...reserved);
    const priority = (key: string) => key === hoverKey.current || labelRefs.current.get(key) === document.activeElement;
    entries.sort((a, b) => Number(priority(b.point.key)) - Number(priority(a.point.key)) || a.at.depth - b.at.depth);
    entries.forEach(({ point, at, radius }, order) => {
      const element = labelRefs.current.get(point.key);
      if (!element) return;
      const { width, height } = labelSizes.current.get(point.key) ?? { width: element.offsetWidth, height: element.offsetHeight };
      const candidates = [[at.x - width / 2, at.y - radius - 5 - height], [at.x - width / 2, at.y + radius + 5], [at.x + radius + 6, at.y - height / 2], [at.x - radius - 6 - width, at.y - height / 2]]
        .map(([left, top]) => ({ left: left!, top: top!, right: left! + width, bottom: top! + height }));
      const fits = (rect: typeof candidates[number]) => rect.left >= 2 && rect.top >= 2 && rect.right <= bounds.width - 2 && rect.bottom <= bounds.height - 2
        && !placed.some((other) => rect.left < other.right + 3 && rect.right > other.left - 3 && rect.top < other.bottom + 2 && rect.bottom > other.top - 2);
      const free = candidates.find(fits);
      const rect = free ?? candidates[0]!;
      element.dataset.collided = String(!free && !priority(point.key));
      if (free || priority(point.key)) placed.push(rect);
      element.style.transform = `translate(${rect.left}px, ${rect.top}px)`;
      element.style.zIndex = String(entries.length - order);
    });
  };

  useEffect(() => {
    if (!canvasHost.current || !stage.current) return;
    let scene: LandscapeScene;
    try { scene = new LandscapeScene(canvasHost.current, (current) => onFrame.current(current)); } catch { setUnsupported(true); return; }
    sceneRef.current = scene;
    let first = true;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry || entry.contentRect.width <= 0 || entry.contentRect.height <= 0) return;
      scene.resize(entry.contentRect.width, entry.contentRect.height);
      setWidth(entry.contentRect.width);
      if (first) { scene.resetView(false); first = false; }
    });
    observer.observe(stage.current);
    return () => { observer.disconnect(); scene.dispose(); sceneRef.current = null; };
  }, []);

  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene || !stage.current) return;
    const style = getComputedStyle(stage.current);
    const fractions = (key: Axis, flipped = false) => scales[key].ticks.map((value) => place(scales[key].fraction(value), flipped));
    scene.setAxes(fractions("x", flip.x), fractions("y", flip.y), fractions("z"), { grid: style.getPropertyValue("--line-soft").trim() || "#1c334f", border: style.getPropertyValue("--line").trim() || "#2c4668", wall: style.getPropertyValue("--surface-hover").trim() || "#142843" });
    scene.setPoints(points.map((point) => ({ key: point.key, x: place(scales.x.fraction(point.x), flip.x), y: place(scales.y.fraction(point.y), flip.y), z: scales.z.fraction(point.z), color: point.color, shape: point.shape, detail: point.detail })), path);
  }, [points, scales, flip.x, flip.y, path, theme]);

  useLayoutEffect(() => {
    const measure = <T extends HTMLElement>(elements: Map<string, T>) => new Map([...elements].map(([key, element]) => [key, { width: element.offsetWidth, height: element.offsetHeight }]));
    labelSizes.current = measure(labelRefs.current);
    overlaySizes.current = measure(overlayRefs.current);
    sceneRef.current?.requestRender();
  }, [points, overlays, theme, width]);

  // Place the hover card beside the pointer or point, flipped and clamped so it stays inside the chart.
  useLayoutEffect(() => {
    const element = cardRef.current, bounds = stage.current;
    if (!element || !bounds || !hover) return;
    const { offsetWidth: w, offsetHeight: h } = element, { clientWidth: W, clientHeight: H } = bounds;
    const left = hover.x + 18 + w <= W - 8 ? hover.x + 18 : hover.x - 18 - w;
    const top = hover.y + 18 + h <= H - 8 ? hover.y + 18 : hover.y - 18 - h;
    element.style.left = `${Math.max(8, Math.min(left, W - w - 8))}px`;
    element.style.top = `${Math.max(8, Math.min(top, H - h - 8))}px`;
  }, [hover]);

  useEffect(() => { if (hover && !keys.has(hover.key)) setHover(undefined); }, [keys, hover]);
  useEffect(() => { sceneRef.current?.setView(view); }, [view]);
  useEffect(() => { sceneRef.current?.setEmphasis(hover?.key, emphasized); }, [hover?.key, emphasized, points]);

  const localPosition = (clientX: number, clientY: number) => {
    const rect = stage.current!.getBoundingClientRect();
    return { x: clientX - rect.left, y: clientY - rect.top };
  };
  const hoverLabel = (key: string) => {
    const scene = sceneRef.current, position = scene?.pointPosition(key);
    if (!scene || !position) return;
    const at = scene.project(position);
    setHover({ key, x: at.x, y: at.y });
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!(event.target instanceof HTMLCanvasElement) || !sceneRef.current) return;
    if (event.buttons) { if (hover) setHover(undefined); return; }
    const key = sceneRef.current.pick(event.clientX, event.clientY);
    setHover(key ? { key, ...localPosition(event.clientX, event.clientY) } : undefined);
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const start = press.current;
    press.current = null;
    if (!start || !(event.target instanceof HTMLCanvasElement) || Math.hypot(event.clientX - start.x, event.clientY - start.y) > 5) return;
    const key = sceneRef.current?.pick(event.clientX, event.clientY);
    if (key && keys.has(key)) onSelect(key);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || view !== "3d") return;
    const delta = { ArrowLeft: [-0.12, 0], ArrowRight: [0.12, 0], ArrowUp: [0, -0.08], ArrowDown: [0, 0.08] }[event.key];
    if (!delta) return;
    event.preventDefault();
    sceneRef.current?.rotateBy(delta[0]!, delta[1]!);
  };

  const content = hover && keys.has(hover.key) ? card(hover.key) : undefined;
  const cardWidth = Math.min(300, Math.max(0, width - 16));
  const views: Array<{ value: LandscapeView; label: string }> = [{ value: "3d", label: "3D" }, { value: "front", label: viewLabels.front }, { value: "top", label: viewLabels.top }];

  return <>
    <div className="report-section-heading landscape-heading">
      <div><h2>{title}</h2><span>{subtitle}</span></div>
      <div className="report-actions" role="group" aria-label="Chart view">
        {views.map((option) => <button key={option.value} className={`button ${view === option.value ? "primary" : "secondary"}`} aria-pressed={view === option.value} onClick={() => { setView(option.value); setHover(undefined); }}>{option.label}</button>)}
        <button className="button secondary" disabled={view !== "3d"} onClick={() => sceneRef.current?.resetView()}>Reset view</button>
      </div>
    </div>
    <p className="report-caption" id={instructionsId}>{view === "3d"
      ? "Drag to rotate · pinch or Ctrl/⌘ + scroll to zoom · arrow keys rotate when the chart is focused. Hover a point for a summary; click it for every task."
      : `Flat view of ${(view === "front" ? viewLabels.front : viewLabels.top).toLowerCase()}. Hover a point for a summary; click it for every task.`}</p>
    {unsupported ? <div className="report-empty"><h2>3D rendering is unavailable</h2><p>This browser could not start WebGL. The table below lists every point.</p></div> :
    <div className={`landscape-stage${hover ? " is-pointing" : ""}`} ref={stage} tabIndex={0} role="group" aria-roledescription="3D chart" aria-label={ariaLabel} aria-describedby={instructionsId}
      onKeyDown={onKeyDown} onPointerMove={onPointerMove} onPointerDown={(event) => { if (event.target instanceof HTMLCanvasElement) press.current = { x: event.clientX, y: event.clientY }; }} onPointerUp={onPointerUp}
      onPointerLeave={() => { if (!(document.activeElement instanceof HTMLButtonElement && stage.current?.contains(document.activeElement))) setHover(undefined); press.current = null; }}>
      <div className="landscape-canvas-host" ref={canvasHost} />
      <div className="landscape-overlay" aria-hidden="true">{ideal && <span className="landscape-ideal" ref={idealRef}><i />Ideal</span>}{overlays.map((overlay) => <span key={overlay.id} ref={(element) => { if (element) overlayRefs.current.set(overlay.id, element); else overlayRefs.current.delete(overlay.id); }} className={overlay.title ? "landscape-axis-title" : "landscape-tick"}>{overlay.text}</span>)}</div>
      {labelled.map((point) => {
        const faded = !!emphasized && !emphasized.has(point.key);
        return <button key={point.key} ref={(element) => { if (element) labelRefs.current.set(point.key, element); else labelRefs.current.delete(point.key); }} className={`landscape-label${hover?.key === point.key ? " is-active" : ""}${faded ? " is-faded" : ""}`}
          aria-label={point.label!.ariaLabel}
          onMouseEnter={() => hoverLabel(point.key)} onMouseLeave={() => setHover(undefined)} onFocus={() => hoverLabel(point.key)} onBlur={() => setHover(undefined)} onClick={() => onSelect(point.key)}>
          {point.label!.content}
        </button>;
      })}
      {content && <div className="landscape-card" role="tooltip" ref={cardRef} style={{ width: cardWidth }}>{content}</div>}
    </div>}
    {children}
  </>;
}
