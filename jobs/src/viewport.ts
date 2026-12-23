export type Viewport = { width: number; height: number };
export type Device = "phone" | "tablet" | "laptop" | "desktop" | "unknown";

// Full-screen screenshots carry a usable size; crops don't, so anything not listed is a crop.
const SCREENS: [w: number, h: number, scale: number][] = [
  [1179, 2556, 3], // iPhone 14 Pro, 15, 16
  [1290, 2796, 3], // Pro Max / Plus
  [1170, 2532, 3], // iPhone 12 to 14
  [1206, 2622, 3], // iPhone 16 Pro
  [1320, 2868, 3], // iPhone 16 Pro Max
  [1125, 2436, 3], // X, XS, 11 Pro
  [828, 1792, 2], // XR, 11
  [750, 1334, 2], // SE
  [1080, 2400, 2.625], // common Android
  [1440, 3120, 3.5], // Pixel Pro
  [2880, 1800, 2], // MacBook Pro 15
  [2560, 1600, 2], // MacBook 13
  [2940, 1912, 2], // MacBook Air 13
  [2880, 1864, 2], // MacBook Air 15
  [3024, 1964, 2], // MacBook Pro 14
  [3456, 2234, 2], // MacBook Pro 16
  [1920, 1080, 1],
  [2560, 1440, 1],
  [3840, 2160, 2],
];

export const PHONE: Viewport = { width: 393, height: 852 };
export const HALF: Viewport = { width: 760, height: 900 };
export const LAPTOP: Viewport = { width: 1440, height: 900 };

// A known full-screen screenshot, portrait or (for phones) landscape.
export function fromScreenshot(w?: number | null, h?: number | null): Viewport | null {
  if (!w || !h) return null;
  for (const [sw, sh, scale] of SCREENS) {
    if (sw === w && sh === h)
      return { width: Math.round(w / scale), height: Math.round(h / scale) };
    if (sw < sh && sw === h && sh === w)
      return { width: Math.round(w / scale), height: Math.round(h / scale) };
  }
  return null;
}

type Size = { w?: number | null; h?: number | null };

// Words that name a size outright. They beat any screenshot: "half screen" with a full-display
// screenshot attached means the reporter shrank the window. A WxH equal to an attached image's
// own pixel size is the image's size, not the viewport, so it's ignored.
export function explicitWords(
  words: string | null | undefined,
  device: Device,
  images: Size[] = [],
): Viewport | null {
  const t = (words ?? "").toLowerCase();
  for (const m of t.matchAll(/\b(\d{3,4})\s*(?:x|×|by)\s*(\d{3,4})\b/g)) {
    const [w, h] = [Number(m[1]), Number(m[2])];
    if (!images.some((i) => i.w === w && i.h === h)) return { width: w, height: h };
  }
  const px = t.match(/\b(\d{3,4})\s*px\b/);
  if (px)
    return { width: Number(px[1]), height: device === "phone" ? PHONE.height : LAPTOP.height };
  if (/half|split|side by side|narrow|small window|resiz/.test(t)) return HALF;
  return null;
}

export function genericWords(words: string | null | undefined, device: Device): Viewport | null {
  const t = (words ?? "").toLowerCase();
  if (/phone|mobile|iphone|android/.test(t) || device === "phone") return PHONE;
  if (device === "tablet" || /ipad|tablet/.test(t)) return { width: 820, height: 1180 };
  if (
    /laptop|desktop|full ?screen|16:9|monitor/.test(t) ||
    device === "laptop" ||
    device === "desktop"
  )
    return LAPTOP;
  return null;
}

// Explicit size words, then a known device's full screenshot, then generic words.
export function inferViewport(
  images: Size[],
  words: string | null | undefined,
  device: Device,
): Viewport | null {
  const explicit = explicitWords(words, device, images);
  if (explicit) return explicit;
  for (const i of images) {
    const v = fromScreenshot(i.w, i.h);
    if (v) return v;
  }
  return genericWords(words, device);
}

export const viewportString = (v: Viewport | null) => (v ? `${v.width}x${v.height}` : null);
export function parseViewport(s: string | null | undefined): Viewport | null {
  const m = s?.match(/^(\d+)x(\d+)$/);
  return m ? { width: Number(m[1]), height: Number(m[2]) } : null;
}
