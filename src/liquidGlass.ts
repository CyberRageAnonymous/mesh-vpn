// Liquid Glass refraction, built once when the UI boots.
//
// Each filter is a displacement lens: pixels near a pane's edge pull their
// backdrop from deeper inside the pane, so wallpaper shapes visibly bend where
// they slide under the glass. The maps come from a small canvas pass and go to
// SVG <feImage> elements. If any step fails I leave `lg-ready` off and the CSS
// falls back to plain frosted blur.

type LensSpec = {
  id: string;
  w: number;
  h: number;
  r: number;
  bevel: number;
  depth: number;
};

// Sizes are the reference shape each map is drawn at. CSS stretches the map to
// the real element with preserveAspectRatio="none".
const LENSES: LensSpec[] = [
  { id: "lg-card", w: 374, h: 132, r: 30, bevel: 22, depth: 16 },
  { id: "lg-card-mid", w: 374, h: 236, r: 30, bevel: 26, depth: 18 },
  { id: "lg-card-tall", w: 374, h: 286, r: 30, bevel: 28, depth: 18 },
  { id: "lg-list", w: 374, h: 380, r: 30, bevel: 26, depth: 16 },
  { id: "lg-strip", w: 374, h: 86, r: 28, bevel: 18, depth: 13 },
  { id: "lg-orb", w: 182, h: 182, r: 91, bevel: 34, depth: 26 },
  { id: "lg-control", w: 150, h: 46, r: 23, bevel: 12, depth: 7 },
  { id: "lg-iconbtn", w: 44, h: 44, r: 22, bevel: 12, depth: 8 },
  { id: "lg-tabbar", w: 400, h: 64, r: 32, bevel: 16, depth: 11 },
  { id: "lg-sheet", w: 444, h: 600, r: 38, bevel: 30, depth: 22 },
  { id: "lg-segment", w: 340, h: 52, r: 26, bevel: 11, depth: 6 },
];

const SVG_NS = "http://www.w3.org/2000/svg";

function makeLensMap(spec: LensSpec): string | null {
  const { w, h, r, bevel } = spec;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const image = ctx.createImageData(w, h);
  const data = image.data;
  const hw = w / 2;
  const hh = h / 2;
  const radius = Math.min(r, hw, hh);

  for (let y = 0; y < h; y += 1) {
    const py = y + 0.5 - hh;
    const ay = Math.abs(py);
    for (let x = 0; x < w; x += 1) {
      const px = x + 0.5 - hw;
      const ax = Math.abs(px);
      const qx = ax - (hw - radius);
      const qy = ay - (hh - radius);

      let inside = 0; // distance from the rounded edge, positive inside
      let nx = 0; // inward normal
      let ny = 0;

      if (qx > 0 && qy > 0) {
        const len = Math.hypot(qx, qy);
        if (len > 0) {
          inside = radius - len;
          nx = (-Math.sign(px) * qx) / len;
          ny = (-Math.sign(py) * qy) / len;
        }
      } else if (qx > 0) {
        inside = radius - qx;
        nx = -Math.sign(px);
      } else if (qy > 0) {
        inside = radius - qy;
        ny = -Math.sign(py);
      } else {
        inside = Math.min(hw - ax, hh - ay);
      }

      let strength = 0;
      if (inside >= 0 && inside < bevel) {
        const t = 1 - inside / bevel;
        strength = t * t;
      }

      const i = (y * w + x) * 4;
      data[i] = Math.round(128 + 127 * nx * strength);
      data[i + 1] = Math.round(128 + 127 * ny * strength);
      data[i + 2] = 128;
      data[i + 3] = 255;
    }
  }

  ctx.putImageData(image, 0, 0);
  return canvas.toDataURL("image/png");
}

function installFilters(): boolean {
  if (typeof document === "undefined") return false;
  try {
    const host = document.createElement("svg");
    host.id = "mesh-liquid-glass";
    host.setAttribute("width", "0");
    host.setAttribute("height", "0");
    host.setAttribute("aria-hidden", "true");
    host.style.position = "absolute";
    host.style.width = "0";
    host.style.height = "0";
    host.style.pointerEvents = "none";

    for (const spec of LENSES) {
      const href = makeLensMap(spec);
      if (!href) return false;

      const filter = document.createElementNS(SVG_NS, "filter");
      filter.setAttribute("id", spec.id);
      filter.setAttribute("x", "0");
      filter.setAttribute("y", "0");
      filter.setAttribute("width", "100%");
      filter.setAttribute("height", "100%");
      filter.setAttribute("color-interpolation-filters", "sRGB");

      const image = document.createElementNS(SVG_NS, "feImage");
      image.setAttribute("href", href);
      image.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", href);
      image.setAttribute("preserveAspectRatio", "none");
      image.setAttribute("x", "0");
      image.setAttribute("y", "0");
      image.setAttribute("width", "100%");
      image.setAttribute("height", "100%");
      image.setAttribute("result", "lens");

      const bend = document.createElementNS(SVG_NS, "feDisplacementMap");
      bend.setAttribute("in", "SourceGraphic");
      bend.setAttribute("in2", "lens");
      bend.setAttribute("scale", String(spec.depth * 2));
      bend.setAttribute("xChannelSelector", "R");
      bend.setAttribute("yChannelSelector", "G");

      filter.appendChild(image);
      filter.appendChild(bend);
      host.appendChild(filter);
    }

    document.body.appendChild(host);
    return true;
  } catch {
    return false;
  }
}

// A soft specular highlight that follows the pointer across glass surfaces.
function installLightPlay(): void {
  const selector =
    ".glass,.btn,.icon-btn,.tabbar,.sheet,.orb-btn,.status-pill,.segmented,.seg-pill,.switch,.path-orb,.ping-badge,.mini-btn,.live-badge,.node-check,.seg-btn,.tab-btn,.toast";

  let queued = false;
  let last: PointerEvent | null = null;

  const paint = () => {
    queued = false;
    const event = last;
    last = null;
    if (!event) return;
    const target = (event.target as Element | null)?.closest?.(selector) as HTMLElement | null;
    if (!target) return;
    const rect = target.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const gx = ((event.clientX - rect.left) / rect.width) * 100;
    const gy = ((event.clientY - rect.top) / rect.height) * 100;
    target.style.setProperty("--gx", `${Math.max(0, Math.min(100, gx)).toFixed(1)}%`);
    target.style.setProperty("--gy", `${Math.max(0, Math.min(100, gy)).toFixed(1)}%`);
  };

  window.addEventListener(
    "pointermove",
    (event) => {
      if (event.pointerType === "touch") return;
      last = event;
      if (!queued) {
        queued = true;
        requestAnimationFrame(paint);
      }
    },
    { passive: true },
  );
}

export function installLiquidGlass(): void {
  if (typeof document === "undefined") return;
  if (document.documentElement.classList.contains("lg-ready")) return;
  if (installFilters()) {
    document.documentElement.classList.add("lg-ready");
    installLightPlay();
  }
}
