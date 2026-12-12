import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { parseFigmaLink } from "@nwplus/hotfix-targets/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bandRows } from "../src/frame.ts";
import {
  ensureFrames,
  indexPack,
  labelFor,
  type PackFile,
  packConfig,
  pickFrame,
  refresh,
  slackPack,
  staleNote,
} from "../src/frames.ts";

const file = (name: string, created: number, width: number, height: number): PackFile => ({
  name,
  created,
  width,
  height,
});

describe("frame pack labels", () => {
  it("labels whole pages by device and states by name", () => {
    expect(labelFor("HackCamp Handoff.png", 1531, 12234)).toBe("desktop-page");
    expect(labelFor("iPhone 16 - 1.png", 393, 10582)).toBe("phone-page");
    expect(labelFor("Navbar Hover.png", 1531, 120)).toBe("navbar-hover-desktop");
    expect(labelFor("FAQ expanded mobile.png", 393, 900)).toBe("faq-expanded-phone");
  });

  it("gives tablet frames their own bucket", () => {
    expect(labelFor("iPad.png", 820, 9000)).toBe("tablet-page");
    const pack = indexPack([file("Handoff.png", 1, 1531, 12234), file("iPad.png", 2, 820, 9000)]);
    expect(pickFrame(pack, "faq", "tablet")?.label).toBe("tablet-page");
  });

  it("indexes the newest per name, then per label", () => {
    const pack = indexPack([
      file("Handoff.png", 5, 1531, 12000),
      file("Handoff.png", 1, 1531, 300),
      file("Old page.png", 3, 1531, 9000),
    ]);
    // The newer Handoff.png (a page) replaces the older one (a state frame), then beats Old page.
    expect(pack.get("desktop-page")?.created).toBe(5);
    expect(pack.get("handoff-desktop")).toBeUndefined();
  });

  it("keeps the newest file per label and honours overrides", () => {
    const pack = indexPack(
      [
        file("Handoff v2.png", 300, 1531, 12000),
        file("Handoff.png", 100, 1531, 12234),
        file("iPhone 16 - 1.png", 200, 393, 10582),
        file("sheep.png", 400, 1531, 800),
      ],
      { "sheep.png": "sheep-hover-desktop" },
    );
    expect(pack.get("desktop-page")?.name).toBe("Handoff v2.png");
    expect(pack.get("phone-page")?.name).toBe("iPhone 16 - 1.png");
    expect(pack.get("sheep-hover-desktop")?.name).toBe("sheep.png");
  });

  it("picks the state frame for hover reports and the page otherwise", () => {
    const pack = indexPack([
      file("Handoff.png", 1, 1531, 12234),
      file("Navbar Hover.png", 2, 1531, 120),
    ]);
    expect(pickFrame(pack, "navbar", "desktop", "hover")?.label).toBe("navbar-hover-desktop");
    expect(pickFrame(pack, "faq", "desktop")?.label).toBe("desktop-page");
    expect(pickFrame(pack, "faq", "phone")).toBeNull();
    const withSection = indexPack([
      file("Handoff.png", 1, 1531, 12234),
      file("faq.png", 2, 393, 541),
    ]);
    expect(pickFrame(withSection, "faq", "phone")).toMatchObject({
      label: "faq-phone",
      page: false,
    });
  });

  it("crops the section's band at the frame's scale, with a margin", () => {
    expect(bandRows(12234, { top: 6828, bottom: 7984, pageHeight: 12271 })).toEqual({
      y: 6727,
      height: 1313,
    });
    expect(bandRows(1000, { top: 0, bottom: 100, pageHeight: 1000 }).y).toBe(0);
  });
});

describe("figma links", () => {
  it("reads design, file, proto and branch URLs and fixes node ids", () => {
    expect(
      parseFigmaLink("https://www.figma.com/design/AbC123/HackCamp?node-id=12-34&t=x"),
    ).toEqual({ file: "AbC123", node: "12:34" });
    expect(parseFigmaLink("https://figma.com/file/AbC123/HackCamp")).toEqual({
      file: "AbC123",
      node: null,
    });
    expect(parseFigmaLink("https://www.figma.com/proto/AbC123/HackCamp?node-id=1-2")).toEqual({
      file: "AbC123",
      node: "1:2",
    });
    expect(
      parseFigmaLink("https://www.figma.com/design/AbC123/branch/BrX9/HackCamp?node-id=5-6"),
    ).toEqual({ file: "BrX9", node: "5:6" });
    expect(parseFigmaLink("https://evil.com/design/AbC123")).toBeNull();
    expect(parseFigmaLink("not a url")).toBeNull();
  });
});

describe("frame refresh against a mocked Figma", () => {
  function mock(version = "v2", fail?: number) {
    const calls: string[] = [];
    const fetcher = (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url.replace("https://api.figma.com/v1", ""));
      if (fail && url.includes("/images/")) return new Response("", { status: fail });
      if (url.includes("/meta")) return Response.json({ file: { version } });
      if (url.includes("/nodes")) {
        return Response.json({
          nodes: {
            "1:2": {
              document: {
                children: [
                  { id: "3:4", name: "Handoff", type: "FRAME" },
                  { id: "5:6", name: "iPhone 16 - 1", type: "FRAME" },
                  { id: "7:8", name: "notes", type: "TEXT" },
                ],
              },
            },
          },
        });
      }
      if (url.includes("/images/"))
        return Response.json({
          images: { "3:4": "https://s3.test/a.png", "5:6": "https://s3.test/b.png" },
        });
      return new Response(new Uint8Array([137, 80, 78, 71]));
    }) as typeof fetch;
    return { calls, fetcher };
  }
  const tier1 = (calls: string[]) =>
    calls.filter((c) => c.includes("/nodes") || c.includes("/images/"));

  it("renders the whole pack with one nodes call and one images call", async () => {
    const { calls, fetcher } = mock();
    let saved = {};
    const published: string[] = [];
    const r = await refresh({
      token: "t",
      file: "KEY",
      page: "1-2",
      fetcher,
      store: {
        get: async () => null,
        put: async (s) => {
          saved = s;
        },
      },
      publish: async (files) => void published.push(...files.map((f) => f.name)),
    });
    expect(r).toEqual({ status: "rendered", count: 2 });
    expect(tier1(calls)).toEqual([
      "/files/KEY/nodes?ids=1%3A2&depth=1",
      "/images/KEY?ids=3%3A4%2C5%3A6&format=png&scale=1",
    ]);
    expect(published).toEqual(["Handoff.png", "iPhone 16 - 1.png"]);
    expect(saved).toMatchObject({ rendered_version: "v2" });
  });

  it("makes no Tier 1 call when the file hasn't changed, and none within the hour", async () => {
    const { calls, fetcher } = mock("v2");
    const publish = async () => {
      throw new Error("should not publish");
    };
    const r = await refresh({
      token: "t",
      file: "KEY",
      page: "1:2",
      fetcher,
      publish,
      now: 10 * 3_600_000,
      store: { get: async () => ({ rendered_version: "v2", checked_at: 0 }), put: async () => {} },
    });
    expect(r.status).toBe("unchanged");
    expect(tier1(calls)).toEqual([]);
    const again = await refresh({
      token: "t",
      file: "KEY",
      page: "1:2",
      fetcher,
      publish,
      now: 1000,
      store: { get: async () => ({ rendered_version: "v1", checked_at: 0 }), put: async () => {} },
    });
    expect(again.status).toBe("checked-recently");
  });

  it("waits out a 429's Retry-After and carries on", async () => {
    const { calls, fetcher } = mock("v3");
    let limited = 0;
    const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("/images/") && limited++ === 0)
        return new Response("", { status: 429, headers: { "retry-after": "7" } });
      return fetcher(input, init);
    }) as typeof fetch;
    const waits: number[] = [];
    const r = await refresh({
      token: "t",
      file: "KEY",
      page: "1:2",
      fetcher: flaky,
      publish: async () => {},
      sleep: async (ms) => void waits.push(ms),
      store: { get: async () => null, put: async () => {} },
    });
    expect(r).toEqual({ status: "rendered", count: 2 });
    expect(waits).toEqual([7000]);
    expect(tier1(calls).filter((c) => c.includes("/images/"))).toHaveLength(1);
  });

  it("keeps the old pack after three 429s and says so", async () => {
    const { fetcher } = mock("v3", 429);
    let saved: unknown = "untouched";
    const waits: number[] = [];
    const r = await refresh({
      token: "t",
      file: "KEY",
      page: "1:2",
      fetcher,
      publish: async () => {},
      sleep: async (ms) => void waits.push(ms),
      store: {
        get: async () => ({ rendered_version: "v2" }),
        put: async (s) => {
          saved = s;
        },
      },
    });
    expect(r).toEqual({ status: "stale", error: "figma rate limit" });
    expect(waits).toHaveLength(2);
    expect(saved).toBe("untouched");
  });
});

describe("frame pack from Slack", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("counts only the bot's and the designers' uploads, and skips huge ones before downloading", async () => {
    process.env.SLACK_BOT_TOKEN = "xoxb-test";
    const png = (user: string, name: string, w = 1531, h = 12000) => ({
      id: `F${name}`,
      user,
      name,
      created: 1,
      mimetype: "image/png",
      original_w: w,
      original_h: h,
      url_private_download: `https://files.slack.com/${name}`,
    });
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("auth.test")) return Response.json({ ok: true, user_id: "UBOT" });
      return Response.json({
        ok: true,
        messages: [
          {
            files: [
              png("UBOT", "Handoff.png"),
              png("UDESIGN", "iPhone.png", 393, 9000),
              png("URANDOM", "Fake.png"),
              png("UBOT", "Huge.png", 10000, 10000),
            ],
          },
        ],
      });
    });
    const files = await slackPack("C1", "1.0", ["UDESIGN"]);
    expect(files.map((f) => f.name)).toEqual(["Handoff.png", "iPhone.png"]);
  });

  it("finds frames for design items only, since only the design check reads them", async () => {
    process.env.SLACK_BOT_TOKEN = "xoxb-test";
    process.env.WORKER_URL = "https://worker.test";
    process.env.HOTFIX_API_SECRET = "secret";
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("/api/settings/design:")) return new Response(null, { status: 404 });
      if (url.endsWith("auth.test")) return Response.json({ ok: true, user_id: "UBOT" });
      return Response.json({ ok: true, messages: [] });
    });
    const dir = mkdtempSync(join(tmpdir(), "frames-"));
    const item = { area: "site", section: "faq", device: "phone", state: null };
    writeFileSync(join(dir, "report.json"), JSON.stringify({ target: "nwhacks-2027" }));
    writeFileSync(
      join(dir, "items.json"),
      JSON.stringify({
        items: [
          { ...item, kind: "site-bug" },
          { ...item, kind: "design" },
        ],
        cost: 0,
      }),
    );
    await ensureFrames(dir);
    expect(JSON.parse(readFileSync(join(dir, "frames.json"), "utf8"))).toEqual({
      1: { frame: null, reason: "no phone frame for faq" },
    });
  });
});

describe("Figma settings saved in the Worker", () => {
  afterEach(() => vi.unstubAllGlobals());
  const target = getTarget("nwhacks-2027");
  const area = target.areas[0];
  if (!area?.design) throw new Error("fixture needs a design area");
  const tbd = {
    ...area,
    design: {
      ...area.design,
      frame_pack: { ...area.design.frame_pack, slack_thread: "TBD" },
      figma: { file: "FIGMA_FILE_KEY_TBD", page: "PAGE_TBD" },
    },
  };
  const worker = (reply: Response) => {
    process.env.WORKER_URL = "https://worker.test";
    process.env.HOTFIX_API_SECRET = "secret";
    vi.stubGlobal("fetch", async (url: string) => {
      expect(url).toBe(`https://worker.test/api/settings/design:${target.id}:${area.id}`);
      return reply;
    });
  };

  it("takes the Figma file, page and thread saved in the Worker over the target file", async () => {
    worker(Response.json({ file: "F1", page: "1:2", thread: "111.222" }));
    expect(await packConfig(target, tbd)).toMatchObject({
      ready: true,
      thread: "111.222",
      figma: { file: "F1", page: "1:2" },
    });
  });

  it("falls back to the target file when nothing's saved, with TBD as unset", async () => {
    worker(new Response(null, { status: 404 }));
    expect(await packConfig(target, tbd)).toMatchObject({ ready: false, figma: null });
  });

  it("falls back to the target file when the Worker's settings read fails", async () => {
    worker(new Response(null, { status: 403 }));
    const filled = {
      ...tbd,
      design: {
        ...tbd.design,
        frame_pack: { ...tbd.design.frame_pack, slack_thread: "9.9" },
        figma: { file: "FILE1", page: "1:2" },
      },
    };
    expect(await packConfig(target, filled)).toMatchObject({
      ready: true,
      thread: "9.9",
      figma: { file: "FILE1", page: "1:2" },
    });
  });

  it("says the Figma token stopped working on a 401 or 403, with the gh line", () => {
    expect(staleNote("figma 403", "nwplus/nwPatch")).toContain(
      "gh secret set FIGMA_TOKEN --repo nwplus/nwPatch",
    );
    expect(staleNote("figma 401", "nwplus/nwPatch")).toContain("stopped working");
    expect(staleNote("figma rate limit", "nwplus/nwPatch")).toContain("may be stale");
  });
});
