import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { sizeTable } from "../src/pr-size.ts";
import { PREVIEW_OFF, previewOff, templateBody } from "../src/publish.ts";
import { apiTarget, CHILD_ENV } from "./fixtures.ts";

const PUBLISH = new URL("../src/publish.ts", import.meta.url).pathname;

// Our own stand-in for the platform's template: the same headings, comments over several lines,
// and a ticked Preview line.
const TEMPLATE = `## Size

<!-- The table from the size script.
     Generated files don't count toward review. -->

## What

<!-- A sentence or two. -->

<!-- For a frontend change:
| Before | After |
|---|---|
-->

## Evidence

<!-- Which e2e flows cover it. -->

## Checklist

- [ ] Lint, types and tests pass

## Preview

<!-- Untick it to skip the preview stack. -->

- [x] **Preview** this pull request on its own stack
`;

// The platform's check: this line skips the preview, and a ticked or missing one runs it.
const SKIP = /^\s*[-*]\s+\[ \]\s+\*\*Preview\*\*/im;
function oneUnticked(body: string) {
  expect(body.split("\n").filter((l) => SKIP.test(l))).toEqual([PREVIEW_OFF]);
  expect(body).not.toMatch(/\[[xX]\]\s+\*\*Preview/i);
}

describe("previewOff", () => {
  it("unticks the template's Preview line where it is", () => {
    const body = previewOff(TEMPLATE);
    expect(body).toBe(
      TEMPLATE.replace("- [x] **Preview** this pull request on its own stack", PREVIEW_OFF),
    );
    oneUnticked(body);
  });

  it("adds the section when there's no Preview line", () => {
    const body = previewOff("## What\n\nx");
    expect(body).toBe(`## What\n\nx\n\n## Preview\n\n${PREVIEW_OFF}`);
    oneUnticked(body);
  });

  it("finds the line in another case and bullet", () => {
    const body = previewOff("## Preview\n\n* [X] **preview** x\n");
    expect(body).toBe(`## Preview\n\n${PREVIEW_OFF}\n`);
    oneUnticked(body);
  });
});

describe("templateBody", () => {
  const o = {
    summary: "Centred the title. $& stays as typed.",
    ticket: { id: "k3f9qz" },
    size: "| Area | Files | + | − |",
    shots: 2,
  };

  it("fills Size, What and Evidence under each heading's comment, with the preview off", () => {
    const body = templateBody(TEMPLATE, {
      ...o,
      baselines: ["e2e/baselines/a.png", "e2e/baselines/b.png"],
    });
    expect(body).toContain("count toward review. -->\n\n| Area | Files | + | − |\n\n## What");
    expect(body).toContain(
      "<!-- A sentence or two. -->\n\n```text\nCentred the title. $& stays as typed.\n```\n\nFrom ticket `k3f9qz`. Before and after shots are in the ticket's Slack thread.\n\n<!-- For a frontend change:",
    );
    expect(body).toContain(
      "<!-- Which e2e flows cover it. -->\n\n2 e2e baselines re-recorded in the Playwright image and checked with a second run: `e2e/baselines/a.png`, `e2e/baselines/b.png`.\n\n## Checklist",
    );
    oneUnticked(body);
  });

  it("fills a template saved with CRLF line endings the same way", () => {
    const args = { ...o, baselines: ["e2e/baselines/a.png"] };
    expect(templateBody(TEMPLATE.replace(/\n/g, "\r\n"), args)).toBe(templateBody(TEMPLATE, args));
  });

  it("builds the four sections itself without a template, Preview last", () => {
    const body = templateBody(null, { ...o, baselines: [] });
    expect(body.match(/^## .+$/gm)).toEqual(["## Size", "## What", "## Evidence", "## Preview"]);
    expect(body).toContain("## Evidence\n\nNo e2e baselines changed.\n\n## Preview");
    oneUnticked(body);
    expect(templateBody(null, { ...o, baselines: ["e2e/baselines/a.png"] })).toContain(
      "1 e2e baseline re-recorded in the Playwright image and checked with a second run: `e2e/baselines/a.png`.",
    );
  });

  it("only points at the Slack thread when shots were posted", () => {
    const body = (shots: number, baselines: string[]) =>
      templateBody(null, { ...o, shots, baselines });
    expect(body(2, [])).toContain(
      "`k3f9qz`. Before and after shots are in the ticket's Slack thread.\n",
    );
    expect(body(0, ["e2e/baselines/a.png"])).toContain(
      "`k3f9qz`. No before and after shots were posted, so the changed e2e frames under Files changed are the before and after.\n",
    );
    expect(body(0, [])).toContain("`k3f9qz`. No before and after shots were posted.\n");
    expect(body(0, [])).not.toContain("Slack");
  });

  // Extra stars around it would come back as **Preview** once one pair went.
  it.each([
    "- [x] **Preview** y",
    "and [X] **PREVIEW** z",
    "- [x] ****Preview**** y",
    "- [x] ***Preview*** y",
    "a [x] ****Preview**** z",
    "+ [x] ****Preview**** z",
  ])("never lets %s in the agent's summary tick or double the real Preview line", (line) => {
    const summary = `Fixed it.\n${line}`;
    oneUnticked(templateBody(TEMPLATE, { ...o, summary, baselines: [] }));
    const body = templateBody(null, { ...o, summary, baselines: [] });
    oneUnticked(body);
    expect(body.split("\n## ").at(-1)).toBe(`Preview\n\n${PREVIEW_OFF}`);
  });
});

// git's errors name the branch and the platform's files, and publish's log is public.
describe("publish's command line", () => {
  // A Worker with one running ticket that has no branch, which publish can't get past.
  async function crash(target: string, area: string) {
    const ticket = { id: "abc123", target, area, state: "running", branch: null, inputs: "{}" };
    const worker = createServer((req, res) => {
      const found = req.method === "GET" && req.url === "/api/tickets/abc123";
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(found ? ticket : {}));
    });
    await new Promise<void>((done) => worker.listen(0, "127.0.0.1", done));
    const { port } = worker.address() as AddressInfo;
    try {
      return await new Promise<[number | null, string]>((done) => {
        const run = spawn(process.execPath, ["--no-warnings", PUBLISH, "abc123", "/nowhere"], {
          env: {
            ...CHILD_ENV,
            WORKER_URL: `http://127.0.0.1:${port}`,
            HOTFIX_API_SECRET: "api",
            GH_TOKEN: "ghs_test",
          },
        });
        let err = "";
        run.stderr.on("data", (d) => {
          err += d;
        });
        run.on("close", (code) => done([code, err]));
      });
    } finally {
      worker.close();
    }
  }

  it("prints one fixed line when a private target's publish fails, and the error otherwise", async () => {
    expect(await crash("platform", "api")).toEqual([
      1,
      "publishing failed, and a private target's error stays out of this log\n",
    ]);
    const [code, err] = await crash(apiTarget.id, "site");
    expect(code).toBe(1);
    expect(err).toContain("ticket has no branch");
  });
});

describe("sizeTable", () => {
  it("gives each area a row, with generated files, the lockfile and images left out of To review", () => {
    const numstat = [
      "12\t3\tapps/api/src/routes/teams.ts",
      "40\t0\tapps/api/src/routes/teams.test.ts",
      "-\t-\te2e/baselines/a/b.png",
      "1200\t1100\tapps/api/openapi.json",
      "2345\t1000\tpnpm-lock.yaml",
    ].join("\n");
    expect(sizeTable(numstat)).toBe(
      [
        "| Area | Files | + | − |",
        "|---|---:|---:|---:|",
        "| Lockfile | 1 | 2,345 | 1,000 |",
        "| API contract + client (generated) | 1 | 1,200 | 1,100 |",
        "| e2e baselines (images) | 1 | 0 | 0 |",
        "| Tests | 1 | 40 | 0 |",
        "| Code | 1 | 12 | 3 |",
        "| **Total** | **5** | **3,597** | **2,103** |",
        "| **To review** (without generated files, lockfile and images) | **2** | **52** | **3** |",
      ].join("\n"),
    );
  });

  it("counts a rename under its new path, and every other area by its first match", () => {
    const numstat = [
      "5\t5\tapps/api/src/{teams.ts => teams.test.ts}",
      "1\t1\tdocs/old.md => apps/api/src/new.ts",
      "3\t0\tpackages/db/{ => migrations}/0004_teams.sql",
      "9\t9\tpackages/db/migrations/meta/0004_snapshot.json",
      "2\t0\tapps/portal/src/route-tree.gen.ts",
      "1\t1\tapps/portal/package.json",
      "4\t0\tREADME.md",
      "6\t2\te2e/flows/teams.ts",
    ].join("\n");
    expect(sizeTable(numstat).split("\n").slice(2)).toEqual([
      "| API contract + client (generated) | 1 | 2 | 0 |",
      "| Drizzle snapshots (generated) | 1 | 9 | 9 |",
      "| Migrations (SQL) | 1 | 3 | 0 |",
      "| Tests | 2 | 11 | 7 |",
      "| Docs | 1 | 4 | 0 |",
      "| Config and infra | 1 | 1 | 1 |",
      "| Code | 1 | 1 | 1 |",
      "| **Total** | **8** | **31** | **18** |",
      "| **To review** (without generated files, lockfile and images) | **6** | **20** | **9** |",
    ]);
  });
});
