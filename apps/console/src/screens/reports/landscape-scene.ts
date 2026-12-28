import {
  BoxGeometry, BufferGeometry, CircleGeometry, Color, ConeGeometry, DirectionalLight, DoubleSide, Float32BufferAttribute, Group,
  HemisphereLight, IcosahedronGeometry, LineBasicMaterial, LineSegments, Mesh, MeshBasicMaterial, MeshStandardMaterial,
  OctahedronGeometry, OrthographicCamera, PerspectiveCamera, PlaneGeometry, Raycaster, Scene, SphereGeometry, Spherical, Vector2, Vector3,
  WebGLRenderer, type Material,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import type { EffortShape } from "./landscape-format.js";

/**
 * World-space plot box. Fractions start at each axis's positive face: x grows toward -X, y grows downward from the ceiling and
 * z grows away from the default camera. Charts that need x growing right or y growing up pass `1 - fraction`.
 */
export const half = { x: 6.5, y: 3, z: 3.5 };
export const axis = { x: (f: number) => half.x - f * half.x * 2, y: (f: number) => half.y - f * half.y * 2, z: (f: number) => half.z - f * half.z * 2 };
export const toWorld = (x: number, y: number, z: number) => new Vector3(axis.x(x), axis.y(y), axis.z(z));

export type LandscapeView = "3d" | "front" | "top";
/** A detail point is a small, translucent individual-task marker without a drop line. */
export interface ScenePoint { key: string; x: number; y: number; z: number; color: string; shape: EffortShape; detail?: boolean }
export interface SceneTheme { grid: string; border: string; wall: string }
export interface SceneLayout { backZ: number; nearZ: number; sideX: number; nearX: number }

const defaultDirection = new Vector3(0.8, 0.5, 1.5).normalize();
const markerSize = 0.24;

function markerGeometry(shape: EffortShape): BufferGeometry {
  switch (shape) {
    case "cone": return new ConeGeometry(markerSize * 1.15, markerSize * 2.1, 3);
    case "box": return new BoxGeometry(markerSize * 1.6, markerSize * 1.6, markerSize * 1.6);
    case "octahedron": return new OctahedronGeometry(markerSize * 1.35);
    case "icosahedron": return new IcosahedronGeometry(markerSize * 1.15);
    default: return new SphereGeometry(markerSize, 24, 16);
  }
}

function lines(segments: number[][]): BufferGeometry {
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(segments.flat(), 3));
  return geometry;
}

interface PointObjects { mesh: Mesh<BufferGeometry, MeshStandardMaterial>; hit: Mesh; drop?: LineSegments<BufferGeometry, LineBasicMaterial>; shadow?: Mesh<BufferGeometry, MeshBasicMaterial>; color: Color; detail: boolean }
const detailOpacity = 0.6;

/** Imperative Three.js landscape. React owns the HTML overlays and receives a callback after every rendered frame. */
export class LandscapeScene {
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly perspective = new PerspectiveCamera(30, 1, 0.1, 400);
  private readonly ortho = new OrthographicCamera(-1, 1, 1, -1, 0.1, 400);
  private readonly controls: OrbitControls;
  private readonly raycaster = new Raycaster();
  private readonly grid = new Group();
  private readonly back = new Group();
  private readonly side = new Group();
  private readonly points = new Group();
  private readonly objects = new Map<string, PointObjects>();
  private readonly gridMaterial = new LineBasicMaterial();
  private readonly borderMaterial = new LineBasicMaterial();
  private readonly wallMaterial = new MeshBasicMaterial({ transparent: true, opacity: 0.35, side: DoubleSide, depthWrite: false });
  private path?: LineSegments<BufferGeometry, LineBasicMaterial>;
  private currentView: LandscapeView = "3d";
  private size = { width: 1, height: 1 };
  private frame = 0;
  private tween?: { from: Vector3; to: Vector3; start: number };
  private stopWheel = (event: WheelEvent) => { if (!event.ctrlKey && !event.metaKey) event.stopImmediatePropagation(); };

  constructor(host: HTMLElement, private readonly onFrame: (scene: LandscapeScene) => void) {
    this.renderer = new WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.domElement.className = "landscape-canvas";
    host.append(this.renderer.domElement);
    // Plain scrolling must keep scrolling the page; zoom needs a pinch or Ctrl/⌘ + scroll. Registered before OrbitControls.
    this.renderer.domElement.addEventListener("wheel", this.stopWheel, { capture: true });
    this.controls = new OrbitControls(this.perspective, this.renderer.domElement);
    Object.assign(this.controls, { enablePan: false, enableDamping: true, dampingFactor: 0.12, rotateSpeed: 0.8, zoomSpeed: 0.6, minPolarAngle: 0.05, maxPolarAngle: Math.PI / 2 - 0.03 });
    this.controls.target.set(0, -0.9, 0);
    this.controls.addEventListener("change", () => this.requestRender());
    this.controls.addEventListener("start", () => { this.tween = undefined; });
    this.scene.add(new HemisphereLight(0xffffff, 0x445566, 1.9));
    const sun = new DirectionalLight(0xffffff, 1.6);
    sun.position.set(4, 10, 7);
    this.scene.add(sun, this.grid, this.back, this.side, this.points);
    this.ortho.position.set(0, 0, 60);
  }

  get view() { return this.currentView; }
  get camera() { return this.currentView === "3d" ? this.perspective : this.ortho; }

  /** Rebuild wall and floor grid lines at the tick fractions of each axis. */
  setAxes(x: number[], y: number[], z: number[], theme: SceneTheme) {
    this.gridMaterial.color.set(theme.grid);
    this.borderMaterial.color.set(theme.border);
    this.wallMaterial.color.set(theme.wall);
    for (const group of [this.grid, this.back, this.side]) for (const child of [...group.children]) { group.remove(child); if (child instanceof LineSegments || child instanceof Mesh) child.geometry.dispose(); }
    const { x: X, y: Y, z: Z } = axis;
    const inner = (values: number[]) => values.filter((value) => value > 0 && value < 1);
    const floor = new Mesh(new PlaneGeometry(half.x * 2, half.z * 2), this.wallMaterial);
    floor.rotation.x = -Math.PI / 2; floor.position.y = -half.y - 0.002;
    this.grid.add(floor, new LineSegments(lines([...inner(x).map((f) => [X(f), -half.y, -half.z, X(f), -half.y, half.z]), ...inner(z).map((f) => [-half.x, -half.y, Z(f), half.x, -half.y, Z(f)])]), this.gridMaterial),
      new LineSegments(lines([[-half.x, -half.y, -half.z, half.x, -half.y, -half.z], [-half.x, -half.y, half.z, half.x, -half.y, half.z], [-half.x, -half.y, -half.z, -half.x, -half.y, half.z], [half.x, -half.y, -half.z, half.x, -half.y, half.z]]), this.borderMaterial));
    // The back and side walls are drawn at local zero and moved to whichever side is farther from the camera each frame.
    this.back.add(new Mesh(new PlaneGeometry(half.x * 2, half.y * 2), this.wallMaterial),
      new LineSegments(lines([...inner(x).map((f) => [X(f), -half.y, 0, X(f), half.y, 0]), ...inner(y).map((f) => [-half.x, Y(f), 0, half.x, Y(f), 0])]), this.gridMaterial),
      new LineSegments(lines([[-half.x, half.y, 0, half.x, half.y, 0], [-half.x, -half.y, 0, -half.x, half.y, 0], [half.x, -half.y, 0, half.x, half.y, 0]]), this.borderMaterial));
    const sideWall = new Mesh(new PlaneGeometry(half.z * 2, half.y * 2), this.wallMaterial);
    sideWall.rotation.y = Math.PI / 2;
    this.side.add(sideWall,
      new LineSegments(lines([...inner(z).map((f) => [0, -half.y, Z(f), 0, half.y, Z(f)]), ...inner(y).map((f) => [0, Y(f), -half.z, 0, Y(f), half.z])]), this.gridMaterial),
      new LineSegments(lines([[0, half.y, -half.z, 0, half.y, half.z], [0, -half.y, -half.z, 0, half.y, -half.z], [0, -half.y, half.z, 0, half.y, half.z]]), this.borderMaterial));
    this.requestRender();
  }

  /** Replace every marker; `path` joins the listed points, in order, with a line. */
  setPoints(points: ScenePoint[], path?: { keys: string[]; color: string }) {
    this.clearPoints();
    for (const point of points) {
      const color = new Color(point.color);
      const position = toWorld(point.x, point.y, point.z);
      const detail = !!point.detail;
      const mesh = new Mesh(detail ? new SphereGeometry(markerSize * 0.45, 12, 8) : markerGeometry(point.shape),
        new MeshStandardMaterial({ color, roughness: 0.42, metalness: 0.05, transparent: detail, opacity: detail ? detailOpacity : 1 }));
      mesh.position.copy(position);
      if (point.shape === "octahedron" && !detail) mesh.rotation.y = Math.PI / 4;
      const hit = new Mesh(new SphereGeometry(markerSize * (detail ? 0.9 : 2.4), 12, 8), new MeshBasicMaterial({ colorWrite: false, depthWrite: false }));
      hit.position.copy(position); hit.userData.key = point.key;
      if (detail) {
        this.points.add(mesh, hit);
        this.objects.set(point.key, { mesh, hit, color, detail });
        continue;
      }
      const drop = new LineSegments(lines([[position.x, position.y - markerSize, position.z, position.x, -half.y, position.z]]), new LineBasicMaterial({ color, transparent: true, opacity: 0.55 }));
      const shadow = new Mesh(new CircleGeometry(markerSize * 0.9, 24), new MeshBasicMaterial({ color, transparent: true, opacity: 0.35, depthWrite: false }));
      shadow.rotation.x = -Math.PI / 2; shadow.position.set(position.x, -half.y + 0.01, position.z);
      this.points.add(mesh, hit, drop, shadow);
      this.objects.set(point.key, { mesh, hit, drop, shadow, color, detail });
    }
    const route = path?.keys.flatMap((key) => this.objects.get(key)?.mesh.position ?? []) ?? [];
    if (route.length > 1) {
      this.path = new LineSegments(lines(route.slice(1).map((to, index) => [route[index]!.x, route[index]!.y, route[index]!.z, to.x, to.y, to.z])), new LineBasicMaterial({ color: path!.color, transparent: true, opacity: 0.7 }));
      this.points.add(this.path);
    }
    this.requestRender();
  }

  /** Enlarge the hovered point and fade points outside an optional emphasis set (legend hover). */
  setEmphasis(hovered: string | undefined, emphasized: Set<string> | undefined) {
    for (const [key, { mesh, drop, shadow, color, detail }] of this.objects) {
      const faded = !!emphasized && !emphasized.has(key) && key !== hovered;
      mesh.scale.setScalar(key === hovered ? detail ? 1.8 : 1.4 : 1);
      mesh.material.emissive.copy(key === hovered ? color : new Color(0x000000)).multiplyScalar(0.35);
      mesh.material.transparent = faded || detail; mesh.material.opacity = faded ? detail ? 0.1 : 0.18 : detail && key !== hovered ? detailOpacity : 1;
      if (drop) drop.material.opacity = faded ? 0.1 : key === hovered ? 0.95 : 0.55;
      if (shadow) shadow.material.opacity = faded ? 0.08 : 0.35;
    }
    this.requestRender();
  }

  setView(view: LandscapeView) {
    this.currentView = view;
    this.tween = undefined;
    this.controls.enabled = view === "3d";
    if (view === "top") { this.ortho.up.set(0, 0, -1); this.ortho.position.set(0, 60, 0); }
    else { this.ortho.up.set(0, 1, 0); this.ortho.position.set(0, 0, 60); }
    this.ortho.lookAt(0, 0, 0);
    this.fit();
  }

  resize(width: number, height: number) {
    this.size = { width: Math.max(1, width), height: Math.max(1, height) };
    this.renderer.setSize(this.size.width, this.size.height);
    this.fit();
  }

  /** Animate the perspective camera back to the default oblique view at a distance that fits the box. */
  resetView(animate = true) {
    this.controls.target.set(0, -0.9, 0);
    const to = defaultDirection.clone().multiplyScalar(this.fitDistance()).add(this.controls.target);
    if (!animate) { this.perspective.position.copy(to); this.controls.update(); this.requestRender(); return; }
    this.tween = { from: this.perspective.position.clone(), to, start: performance.now() };
    this.requestRender();
  }

  /** Keyboard rotation: azimuth and polar deltas in radians. */
  rotateBy(azimuth: number, polar: number) {
    if (this.currentView !== "3d") return;
    const offset = this.perspective.position.clone().sub(this.controls.target);
    const spherical = new Spherical().setFromVector3(offset);
    spherical.theta += azimuth;
    spherical.phi = Math.min(this.controls.maxPolarAngle, Math.max(this.controls.minPolarAngle, spherical.phi + polar));
    this.perspective.position.copy(this.controls.target).add(new Vector3().setFromSpherical(spherical));
    this.controls.update();
    this.requestRender();
  }

  /** The key of the point under a viewport coordinate, if any. */
  pick(clientX: number, clientY: number): string | undefined {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new Vector2((clientX - rect.left) / rect.width * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    return this.raycaster.intersectObjects([...this.objects.values()].map((entry) => entry.hit), false)[0]?.object.userData.key as string | undefined;
  }

  /** Project a world position into host pixels. */
  project(world: Vector3) {
    const projected = world.clone().project(this.camera);
    return { x: (projected.x + 1) / 2 * this.size.width, y: (1 - projected.y) / 2 * this.size.height, depth: world.distanceTo(this.camera.position), visible: projected.z > -1 && projected.z < 1 };
  }

  pointPosition(key: string): Vector3 | undefined { return this.objects.get(key)?.mesh.position; }

  /** Walls sit on the far side of the box; labels use the near edges. */
  layout(): SceneLayout {
    const position = this.camera.position;
    const backZ = position.z >= 0 ? -half.z : half.z;
    const sideX = position.x >= 0 ? -half.x : half.x;
    return { backZ, nearZ: -backZ, sideX, nearX: -sideX };
  }

  requestRender() {
    if (!this.frame) this.frame = requestAnimationFrame(() => this.render());
  }

  dispose() {
    cancelAnimationFrame(this.frame);
    this.renderer.domElement.removeEventListener("wheel", this.stopWheel, { capture: true });
    this.controls.dispose();
    this.clearPoints();
    this.setAxes([], [], [], { grid: "#000", border: "#000", wall: "#000" });
    for (const material of [this.gridMaterial, this.borderMaterial, this.wallMaterial]) material.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  private render() {
    this.frame = 0;
    let moving = false;
    if (this.tween && this.currentView === "3d") {
      const progress = Math.min(1, (performance.now() - this.tween.start) / 450);
      const eased = 1 - (1 - progress) ** 3;
      this.perspective.position.lerpVectors(this.tween.from, this.tween.to, eased);
      if (progress >= 1) this.tween = undefined; else moving = true;
    }
    if (this.currentView === "3d") moving = this.controls.update() || moving;
    const { backZ, sideX } = this.layout();
    this.back.position.z = backZ; this.side.position.x = sideX;
    this.renderer.render(this.scene, this.camera);
    this.onFrame(this);
    if (moving) this.requestRender();
  }

  /** Distance at which the box (plus room for labels) fills the viewport from a direction; iterated because perspective is non-linear. */
  private fitDistance(direction = defaultDirection) {
    const probe = this.perspective.clone();
    const target = this.controls.target;
    const corners = [-1, 1].flatMap((x) => [-1, 1.25].flatMap((y) => [-1, 1].map((z) => new Vector3(x * (half.x + 0.5), y * half.y, z * (half.z + 0.5)))));
    let distance = 30;
    for (let pass = 0; pass < 5; pass++) {
      probe.position.copy(direction).normalize().multiplyScalar(distance).add(target);
      probe.lookAt(target);
      probe.updateMatrixWorld();
      const extent = Math.max(...corners.map((corner) => { const ndc = corner.clone().project(probe); return Math.max(Math.abs(ndc.x) / 0.9, Math.abs(ndc.y) / 0.86); }));
      distance *= extent;
    }
    return distance;
  }

  private fit() {
    const aspect = this.size.width / this.size.height;
    this.perspective.aspect = aspect;
    this.perspective.updateProjectionMatrix();
    const direction = this.perspective.position.lengthSq() ? this.perspective.position.clone().sub(this.controls.target) : defaultDirection;
    const distance = this.fitDistance(direction);
    Object.assign(this.controls, { minDistance: distance * 0.4, maxDistance: distance * 1.8 });
    if (!this.tween) this.perspective.position.copy(direction).setLength(distance).add(this.controls.target);
    // Flat views: leave room for tick labels and the axis title outside the plotted face.
    // The cost axis labels the left edge of the front view; follow-ups label the right edge of the top view.
    const halfWidth = half.x + 2, halfHeight = (this.currentView === "top" ? half.z : half.y) + 1.6;
    const scale = Math.max(halfWidth / aspect, halfHeight), shift = this.currentView === "top" ? 0.5 : -0.4;
    Object.assign(this.ortho, { left: -scale * aspect + shift, right: scale * aspect + shift, top: scale - 0.15, bottom: -scale - 0.15 });
    this.ortho.updateProjectionMatrix();
    this.controls.update();
    this.requestRender();
  }

  private clearPoints() {
    for (const { mesh, hit, drop, shadow } of this.objects.values()) for (const object of [mesh, hit, drop, shadow]) {
      if (!object) continue;
      object.geometry.dispose();
      (object.material as Material).dispose();
    }
    if (this.path) { this.path.geometry.dispose(); this.path.material.dispose(); this.path = undefined; }
    this.points.clear();
    this.objects.clear();
  }
}
