import {
  constants,
  createReadStream,
  existsSync,
  fstatSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, extname, join, normalize, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { type Browser, chromium, devices, type Page, webkit } from "playwright";
import { parseViewport, type Viewport } from "./viewport.ts";

const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
  ".txt": "text/plain",
};

// A static server for a build's out/ folder, like Firebase Hosting with cleanUrls.
export function serve(dir: string): Promise<{ url: string; server: Server }> {
  // Real path of the nearest folder that exists plus the rest, so out/ being a symlink out
  // doesn't count as inside.
  const abs = resolve(dir);
  let head = dirname(abs);
  while (!existsSync(head)) head = dirname(head);
  const base = join(realpathSync(head), relative(head, abs));
  const server = createServer((req, res) => {
    let path: string;
    try {
      path = normalize(decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/")).replace(
        /^(\.\.[/\\])+/,
        "",
      );
    } catch {
      res.writeHead(400).end("bad request");
      return;
    }
    const candidates = [join(dir, path), join(dir, path, "index.html"), join(dir, `${path}.html`)];
    // shortcut: off Linux a folder swapped for a symlink mid-request gets past this check, fine
    // while only `pnpm local` serves there; upgrade before the agent runs unwatched off Linux.
    const file = candidates
      .map((f) => {
        try {
          const real = realpathSync(f);
          return real.startsWith(base + sep) && statSync(real).isFile() ? real : "";
        } catch {
          return "";
        }
      })
      .find(Boolean);
    if (!file) {
      res.writeHead(404).end("not found");
      return;
    }
    // Non-blocking, so a FIFO swapped in after the check opens at once and gets a 404 below.
    // Node hands numeric flags straight to open(), but its types only allow strings.
    const stream = createReadStream(file, {
      flags: (constants.O_RDONLY | constants.O_NONBLOCK) as unknown as string,
    });
    // Head goes out only once the file is open, so an unreadable one can still get a real status.
    stream.on("open", (fd) => {
      // On Linux the kernel says where the opened file really is, which closes the swap after
      // the check.
      if (process.platform === "linux") {
        let opened = "";
        try {
          opened = readlinkSync(`/proc/self/fd/${fd}`);
        } catch {}
        if (!opened.startsWith(base + sep)) {
          stream.destroy();
          res.writeHead(404).end("not found");
          return;
        }
      }
      if (!fstatSync(fd).isFile()) {
        stream.destroy();
        res.writeHead(404).end("not found");
        return;
      }
      res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
      stream.pipe(res);
    });
    stream.on("error", () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end("read failed");
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`,
        server,
      });
    }),
  );
}

export type ShotOptions = {
  url: string;
  viewport: Viewport;
  browser?: "chromium" | "webkit";
  section?: string;
  out?: string;
  full?: boolean;
};

// Report words to a DOM node: #id first, then data or aria names, then nav/header for the navbar.
// Sections come from the model by way of triage; only plain ids get anywhere near a selector.
export const SECTION_ID = /^[a-z0-9-]{1,40}$/;

export const SECTION_SELECTORS = (s: string) => [
  `#${s}`,
  `[data-section="${s}"]`,
  `section[aria-label="${s}" i]`,
  ...(s === "navbar" || s === "nav" ? ["header", "nav"] : []),
  ...(s === "footer" ? ["footer"] : []),
];

// Only what a browser needs to start, so the job's secrets never reach the processes that render
// the page.
export const browserEnv = (env: NodeJS.ProcessEnv = process.env) =>
  Object.fromEntries(
    ["PATH", "HOME", "TMPDIR", "LANG"].flatMap((k) => (env[k] ? [[k, env[k] as string]] : [])),
  );

// The page is untrusted (a PR preview runs agent-written code), so Chromium keeps its sandbox.
// Except in the agent's own shell: Claude Code's sandbox there blocks the user namespaces Chromium's
// needs, and the agent can run that page's code in it anyway.
export const chromiumSandbox = (env: NodeJS.ProcessEnv = process.env) =>
  env.HOTFIX_AGENT_SHELL !== "1";

async function open(o: ShotOptions): Promise<{ browser: Browser; page: Page }> {
  const engine = o.browser === "webkit" ? webkit : chromium;
  const browser = await engine.launch({
    ...(o.browser === "webkit" ? {} : { chromiumSandbox: chromiumSandbox() }),
    env: browserEnv(),
  });
  // iPhone reports get WebKit with the iPhone profile (touch, DPR, UA) at the report's size.
  const phone = o.browser === "webkit" && o.viewport.width < 600 ? devices["iPhone 15"] : undefined;
  const context = await browser.newContext({
    ...(phone ?? {}),
    viewport: o.viewport,
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  // Not networkidle: Firestore keeps a connection open, so it never goes idle.
  await page.goto(o.url, { waitUntil: "load", timeout: 60_000 });
  await page.waitForTimeout(1500);
  return { browser, page };
}

async function find(page: Page, section: string) {
  if (!SECTION_ID.test(section)) throw new Error("section must be a plain id");
  for (const sel of SECTION_SELECTORS(section)) {
    const loc = page.locator(sel).first();
    if ((await loc.count()) && (await loc.isVisible().catch(() => false))) return loc;
  }
  return null;
}

// Scenes are scroll-driven, so walk down to the section the way a person would and let it settle.
async function scrollTo(page: Page, top: number) {
  for (let y = 0; y < top; y += 400) {
    await page.evaluate((v) => window.scrollTo(0, v), y);
    await page.waitForTimeout(60);
  }
  await page.evaluate((v) => window.scrollTo(0, v), top);
  await page.waitForTimeout(1500);
}

export async function measure(o: ShotOptions) {
  const { browser, page } = await open(o);
  try {
    const pageHeight = await page.evaluate(() => document.documentElement.scrollHeight);
    await scrollTo(page, pageHeight);
    await page.evaluate(() => window.scrollTo(0, 0));
    const loc = o.section ? await find(page, o.section) : null;
    const box = loc
      ? await loc.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return { top: r.top + window.scrollY, bottom: r.bottom + window.scrollY };
        })
      : null;
    return {
      ...box,
      pageHeight: await page.evaluate(() => document.documentElement.scrollHeight),
      found: !!box,
    };
  } finally {
    await browser.close();
  }
}

export async function shot(o: ShotOptions) {
  const { browser, page } = await open(o);
  try {
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    const loc = o.section ? await find(page, o.section) : null;
    if (o.section && !loc) throw new Error(`no section matching "${o.section}"`);
    if (loc) {
      const top = await loc.evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
      await scrollTo(page, Math.max(0, top - 40));
      if (o.out) await loc.screenshot({ path: o.out, timeout: 60_000 });
    } else if (o.out) {
      if (o.full)
        await scrollTo(page, await page.evaluate(() => document.documentElement.scrollHeight));
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(o.full ? 1000 : 1500);
      // Off-screen art makes Playwright's full page wider than the viewport; keep the viewport's width.
      const height = await page.evaluate(() => document.documentElement.scrollHeight);
      const clip = o.full ? { x: 0, y: 0, width: o.viewport.width, height } : undefined;
      await page.screenshot({ path: o.out, fullPage: !!o.full, clip, timeout: 120_000 });
    }
    return {
      ...overflow,
      overflowX: overflow.scrollWidth > overflow.innerWidth,
      out: o.out ?? null,
    };
  } finally {
    await browser.close();
  }
}

const USAGE = `node jobs/src/shot.ts (--url <url> | --serve <out dir> [--path /]) --viewport 393x852
  [--browser chromium|webkit] [--section faq] [--out shot.png] [--full] [--measure]
Prints JSON: horizontal overflow, or with --measure the section's top/bottom and page height.`;

if (import.meta.main) {
  const { values: v } = parseArgs({
    options: {
      url: { type: "string" },
      serve: { type: "string" },
      path: { type: "string", default: "/" },
      viewport: { type: "string", default: "1440x900" },
      browser: { type: "string", default: "chromium" },
      section: { type: "string" },
      out: { type: "string" },
      full: { type: "boolean", default: false },
      measure: { type: "boolean", default: false },
    },
  });
  const viewport = parseViewport(v.viewport);
  if ((!v.url && !v.serve) || !viewport || !["chromium", "webkit"].includes(v.browser ?? "")) {
    console.error(USAGE);
    process.exit(1);
  }
  const served = v.serve ? await serve(resolve(v.serve)) : null;
  try {
    const o: ShotOptions = {
      url: served ? `${served.url}${v.path}` : (v.url as string),
      viewport,
      browser: v.browser as "chromium" | "webkit",
      section: v.section,
      out: v.out,
      full: v.full,
    };
    console.log(JSON.stringify(v.measure ? await measure(o) : await shot(o)));
  } finally {
    served?.server.close();
  }
}
