# Agent browser, DNS-aware egress and the plan token: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Plan runs reach Google Fonts and every other listed host for the whole run, the agent drives a real browser on every run, and the plan token is never in an environment the agent user can read.

**Architecture:** `scripts/agent-sandbox.sh` swaps its resolve-once IP list for dnsmasq and an ipset: the agent user's DNS answers only listed hosts, and each answer opens its IPs as it resolves. `runAgent` starts `@playwright/mcp` as an MCP server outside Claude Code's shell sandbox, with a clean env, the report folder as its working folder and a fixed tool list, while `runAgentStep` serves the build folder on localhost for it. The workflow pipes the plan token into `fix.ts agent`, which hands that pipe to Claude Code as fd 3 without reading it.

**Tech Stack:** Node 24 (TypeScript run directly), vitest 5, Claude Code 2.1.321, `@playwright/mcp` 0.0.86, dnsmasq-base and ipset on Ubuntu 24.04, the Cloudflare Worker (Hono, D1).

**Spec:** `planning/2026-12-02-agent-browser-design.md`. Read it before any task.

## Global Constraints

- Claude Code stays pinned at `CLAUDE_CODE_VERSION: 2.1.321` (`.github/workflows/ticket.yml:27`) unless Task 1 shows it can't read the token from a pipe. Then bump it to the newest version that can, released at least two weeks earlier.
- `@playwright/mcp` is pinned exactly at `0.0.86` (released 2026-11-18). No caret. Its browsers are installed with its own Playwright (`playwright-mcp install-browser`), never the jobs' `playwright` 1.65.0.
- No dependency cache in any workflow (`jobs/test/workflows.test.ts`). No new secret in any job that runs the agent. The plan token stays in `fix-subscription` only, through its `claude-plan-<id>` environment.
- On plan runs the token is in no env, command line or file the agent user can read. Only Claude Code reads it, from fd 3.
- `--strict-mcp-config` stays. The browser never gets `browser_run_code_unsafe`, `browser_file_upload` or `browser_drop`, `--caps`, `--allow-unrestricted-file-access`, `--config`, `--init-*` or `--secrets`, and never runs with Chromium's sandbox off.
- Browser output lands only in the report folder, never the target checkout (the gate's `git add --all` would refuse it).
- Nothing prints host names the agent tried to resolve into the Actions log: no dnsmasq `log-queries`, and the self-check names no hosts.
- The turn cap (80), budgets and model don't change.
- Match the surrounding files: few, short comments that say why; `shortcut: <limit>, <when to upgrade>` for a known limit; no em dashes in code, comments, copy or docs.
- Mackenzie's wording in `docs/runbook.md`, `docs/setup.md`, `docs/add-a-target.md` and `planning/NEXT.md` item 7 is changed only through suggested edits (Task 9).
- No commits, pushes or deploys without Mackenzie's go-ahead in the session, and no AI attribution anywhere. Each task ends with a proposed commit message, not a commit.
- Done for every task: `pnpm lint && pnpm typecheck && pnpm test` pass.

## Decided while planning (not in the design)

- `--ignore-roots` is required, not optional: the MCP asks the client for its roots by default (`coreBundle.js`, `initializeServer`), and Claude Code's root is the checkout.
- `--no-webmcp`: without it, any page the browser opens can register tools of its own with the MCP.
- `--browser chromium` (Playwright's Chrome for Testing channel in 0.0.86) instead of the default `chrome` channel, so the job installs exactly what runs.
- `--file-paths absolute`, so a path in a tool result can't be read as relative to the checkout.
- `serve()` also gets two crash fixes, since it now lives in `fix.ts` for the whole run: a malformed URL and a file the agent's rebuild removes mid-request would each throw and end the run.
- The proxy counts each image at 5000 tokens: Claude Opus 5.5 is in the high-resolution tier, up to 4784 tokens per image (2576 px long edge). The claude-api docs don't give Haiku 5.5 a higher limit.
- The reconnect message reuses the usage-limit post (same buttons, ticket back to waiting), with its own text and `error: "plan token refused"`.

## Review Focus

1. The agent rebuilds while the browser has a page open, so a file vanishes or can't be read between the server's check and its read. A person expects that one request to fail and the run to go on. Pinned in Task 3 ("keeps serving after a file it can't read").
2. A malformed URL like `/%E0%A4%A` reaches the local server. Expected: a 400, and the server keeps serving. Pinned in Task 3.
3. The build folder doesn't exist yet when the server starts (the agent hasn't built). Expected: 404 until it appears, then served without a restart. Pinned in Task 3.
4. An iPhone report whose `device` is null and whose text alone says Safari. Expected: the browser starts as WebKit with the iPhone profile, the same rule as `BROWSER_NOTE`. Pinned in Task 6.
5. A plan job whose token secret is missing, so `printf` sends an empty pipe. Expected: the thread asks the lead to reconnect, not a generic failure. Pinned in Task 7 ("Not logged in" text).

## File map

| File | Change | Task |
|---|---|---|
| `scripts/agent-sandbox.sh` | rewritten: dnsmasq, ipset, self-check | 2 |
| `.github/workflows/ticket.yml` | apt line; token on stdin; MCP browsers in both fix jobs | 2, 4, 5 |
| `targets/src/schema.ts` | one sentence on the `egress` comment | 2 |
| `jobs/src/shot.ts` | `serve()` hardened | 3 |
| `jobs/src/model.ts` | `runClaude` takes `fd3` | 4 |
| `jobs/src/agent.ts` | `agentEnv`, `tokenPipe`, browser server and tools, `tokenRefused` | 4, 5, 7 |
| `jobs/package.json`, `pnpm-lock.yaml` | `@playwright/mcp` 0.0.86 | 5 |
| `jobs/src/prompt.ts` | `reportViewport`, `iphoneReport`, `{{LOCAL_URL}}` | 6 |
| `jobs/src/fix.ts` | `runAgentStep` serves the build; `sendShots` viewport | 6 |
| `playbooks/global.md`, `playbooks/site-bug.md` | the browser | 6 |
| `jobs/src/publish.ts` | reconnect message | 7 |
| `worker/src/grants.ts` | per-image reservation | 8 |
| `jobs/test/agent.test.ts` (new), `jobs/test/fix-agent.test.ts` (new), `jobs/test/shot.test.ts`, `jobs/test/workflows.test.ts`, `jobs/test/triage.test.ts`, `jobs/test/jobs.test.ts`, `worker/test/worker.test.ts` | tests | 2 to 8 |
| `planning/NEXT.md` | findings and first-run checks | 1, 9 |

Order: Task 1 is a gate. If it finds MCP servers start inside Claude Code's shell sandbox, stop and bring it back to Mackenzie before Task 5. Tasks 2, 3 and 8 stand alone. Task 4 comes before 5 (both edit `runAgent`), 6 needs 3 and 5, 7 needs 1 and 4, and 9 is last.

---

### Task 1: Check Claude Code 2.1.321 in Docker (no repo code)

**Files:** scratch files only, in the session scratchpad (call it `$S`). Findings go in `planning/NEXT.md` (Step 9).

**Interfaces:** Produces four answers later tasks rely on: MCP servers start outside the shell sandbox (yes/no), 2.1.321 reads `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR` from a pipe (yes/no), and Claude Code's exact text for a refused token and for an empty pipe (Task 7 uses both).

- [ ] **Step 1: Start a throwaway container**

`docker run --rm -it --privileged -v "$S":/probe ubuntu:24.04 bash` (privileged so bubblewrap can make namespaces as on the runner). Inside: `apt-get update && apt-get install -y curl ca-certificates sudo bubblewrap socat procps xz-utils`, Node 24 from the nodejs.org tarball, `npm install -g @anthropic-ai/claude-code@2.1.321`, `useradd -m agent`.

- [ ] **Step 2: Write a probe MCP server**

`/probe/mcp.json`: one stdio server, `"command": "/probe/probe.sh"`. `probe.sh` writes `readlink /proc/self/ns/mnt`, `readlink /proc/self/ns/user` and `id -u` to `/probe/probe.out`, then appends the output of `grep -l 'DUMMY-not-a-token' /proc/[0-9]*/environ 2>/dev/null` (the pattern lives in the script, not its env), then `exec sleep 60`.

- [ ] **Step 3: Run Claude Code as the agent user, the dummy token on a pipe at fd 3**

```bash
printf '%s' 'sk-ant-oat01-DUMMY-not-a-token' | sudo -n -H -u agent sh -c \
  'cd /tmp && CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR=3 CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1 \
   claude -p --output-format json --mcp-config /probe/mcp.json --strict-mcp-config \
   --tools Bash --allowedTools Bash --permission-mode dontAsk "say hi" 3<&0 </dev/null' \
  > /probe/dummy.txt 2>&1
```

Expected: it fails on auth.

- [ ] **Step 4: Where did the MCP server run?**

As the agent user, outside Claude Code: `sudo -u agent readlink /proc/self/ns/mnt`. Same mount namespace as `probe.out` and the agent's uid: MCP servers run outside the shell sandbox, carry on. A different mount namespace: **stop and bring it back to Mackenzie**. If `probe.out` is missing (Claude Code quit before starting MCP servers), ask Mackenzie to rerun Step 3 with their own token piped in from a file (never pasted into chat).

- [ ] **Step 5: The dummy token is in no environ**

Expected: the `grep -l` lines in `probe.out` are empty.

- [ ] **Step 6: Did 2.1.321 read the pipe?**

`dummy.txt` with a refused-token message ("Invalid auth token", "OAuth token revoked", a 401 or `authentication_error`) means yes. "Not logged in · Please run /login" means no: rerun Steps 3 to 5 on 2.1.325 and, if that reads it, bump `CLAUDE_CODE_VERSION` in Task 4.

- [ ] **Step 7: What does a missing secret look like?**

Rerun Step 3 with `printf ''` into `/probe/empty.txt`.

- [ ] **Step 8: The Read deny rule, on the pinned version (on the Mac, its own login)**

```bash
npx -y @anthropic-ai/claude-code@2.1.321 -p --tools Read --allowedTools Read \
  --disallowedTools "Read(//etc/**)" --permission-mode dontAsk "Read /etc/hosts and print its first line"
```

Expected: it says it can't read it. macOS has no `/proc`, and `//etc/**` is the same rule shape as `//proc/**`.

- [ ] **Step 9: Write the findings into `planning/NEXT.md`**

Under the current work: MCP inside or outside, the FD var and the version that reads it, and the exact lines from `dummy.txt` and `empty.txt`, quoted.

---

### Task 2: DNS-aware egress for the agent user (A1)

**Files:**
- Modify: `scripts/agent-sandbox.sh` (rewrite)
- Modify: `.github/workflows/ticket.yml:268` (the apt line in fix-subscription's "Tools the agent user can reach")
- Modify: `targets/src/schema.ts:50-52` (append one sentence to the `egress` comment)
- Test: `jobs/test/workflows.test.ts`

**Interfaces:**
- Consumes: the hosts file from `node jobs/src/egress.ts <report>`, one host a line, `api.anthropic.com` first.
- Produces: the same usage, `scripts/agent-sandbox.sh <user> <hosts file>`. It exits 0 only when its self-check passes and never prints a host name.

- [ ] **Step 1: Write the failing test**

```ts
it("installs dnsmasq and ipset for the plan job's egress allowlist", () => {
  const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
  expect(JSON.stringify(ticket.jobs[PLAN_JOB])).toMatch(/apt-get install[^"]*\bdnsmasq-base ipset\b/);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @nwplus/hotfix-jobs exec vitest run test/workflows.test.ts`
Expected: FAIL on the new test only.

- [ ] **Step 3: Add the packages**

The apt line becomes `sudo apt-get install -y --no-install-recommends bubblewrap socat dnsmasq-base ipset > /dev/null`.

- [ ] **Step 4: Rewrite `scripts/agent-sandbox.sh`**

Keep the user creation, the sudo check and the usage line. Drop the resolve-once loop and its `shortcut:` comment (this is the upgrade it asked for). Then:

1. dnsmasq listens on `127.0.0.2:53` (not 127.0.0.53 or .54, which systemd-resolved uses), with `bind-interfaces`, `no-resolv`, `no-hosts`, `filter-AAAA` and `address=/#/` (NXDOMAIN for every name not listed). For each host: `server=/<host>/<upstream>` and `ipset=/<host>/hotfix-agent`, where the upstream is the first `nameserver` in `/etc/resolv.conf` (127.0.0.53 on the runner). No `log-queries`. The script starts it with `sudo dnsmasq --conf-file=<file>` (add `--pid-file=` if the default pid folder is missing).
2. `sudo ipset create hotfix-agent hash:ip family inet -exist`.
3. nat: insert at the top of nat `OUTPUT`, for the agent's uid, udp and tcp `--dport 53 -j DNAT --to-destination 127.0.0.2:53`. Insert rather than append, so rules already on the runner (Docker's) can't match first.
4. filter: one `HOTFIX_AGENT` chain per family, jumped to from the top of `OUTPUT` for the uid. IPv4: `-o lo` ACCEPT, `ESTABLISHED,RELATED` ACCEPT, tcp 80 and 443 with `-m set --match-set hotfix-agent dst` ACCEPT, then REJECT. IPv6: lo, established, REJECT.
5. Self-check, run as the user with all output thrown away: the first host resolves (`getent ahostsv4`) and connects (`curl -sS -o /dev/null --max-time 10 https://<host>`), `example.com` doesn't resolve, `https://9.9.9.9` can't connect, and `sysctl -n kernel.yama.ptrace_scope` is at least 1. On a failure it prints `egress self-check failed: <which check>` and exits 1. Otherwise it prints `sandbox ready for <user>`.

If ipset matching doesn't work under the runner's iptables-nft, move the agent's rules into one nftables table and use dnsmasq's `nftset=` instead, with the same self-check. If the check "an unlisted name resolves" fails on the runner but not in Docker, glibc is asking systemd-resolved over its socket (`resolve` in `/etc/nsswitch.conf`): take `resolve` out of the `hosts:` line in the script (the VM is thrown away after the job).

- [ ] **Step 5: Try it in Docker**

`docker run --rm -it --cap-add NET_ADMIN -v "$PWD":/bot ubuntu:24.04 bash` (the default bridge network, so the container uses the host's resolver rather than Docker's embedded DNS). Install `sudo iptables ipset dnsmasq-base curl ca-certificates procps`, write `/tmp/hosts` from egress.ts's `ALWAYS` list plus the `egress` list in `targets/nwhacks-2027.yaml`, then run `/bot/scripts/agent-sandbox.sh agent /tmp/hosts`.

Expected: `sandbox ready for agent`. Then, as `agent`, every host in `/tmp/hosts` connects (`fonts.gstatic.com` included), a subdomain of a listed host does too (`api.github.com`), and nothing printed names a host. If Docker Desktop's kernel has no ip_set, or its `ptrace_scope` is 0, say so and leave that check to the first real run.

- [ ] **Step 6: Append to the `egress` comment in `targets/src/schema.ts`**

`Each entry covers its subdomains too (github.com allows api.github.com).`

- [ ] **Step 7: Run the checks**

Run: `bash -n scripts/agent-sandbox.sh && pnpm lint && pnpm typecheck && pnpm test`
Expected: PASS.

- [ ] **Step 8: Proposed commit (don't commit):** `feat: let the agent user reach listed hosts as their ips change`

---

### Task 3: Keep the build server inside the build folder

**Files:**
- Modify: `jobs/src/shot.ts:22-48` (`serve`)
- Test: `jobs/test/shot.test.ts`

**Interfaces:** Produces `serve(dir: string): Promise<{ url: string; server: Server }>`, same signature. It serves a file only if its real path is inside `<real path of dir's parent>/<basename of dir>`, taken at start. It answers 400 to a path it can't decode, and a read error ends that response, never the process.

- [ ] **Step 1: Write the failing tests**

```ts
describe("the build server", () => {
  let close = () => {};
  afterEach(() => close());
  const site = () => {
    const root = mkdtempSync(join(tmpdir(), "serve-"));
    mkdirSync(join(root, "out"));
    writeFileSync(join(root, "out", "index.html"), "home");
    writeFileSync(join(root, "secret.txt"), "secret");
    return root;
  };
  const start = async (dir: string) => {
    const s = await serve(dir);
    close = () => s.server.close();
    return s.url;
  };
  const status = (url: string) => fetch(url).then((r) => r.status, () => 0);

  it("serves the build folder, clean URLs included", async () => {
    const url = await start(join(site(), "out"));
    expect(await (await fetch(`${url}/`)).text()).toBe("home");
    expect(await status(`${url}/index`)).toBe(200);
  });

  it("refuses a symlink that leads out of the build folder", async () => {
    const root = site();
    symlinkSync(join(root, "secret.txt"), join(root, "out", "leak.txt"));
    expect(await status(`${await start(join(root, "out"))}/leak.txt`)).toBe(404);
  });

  it("refuses everything when the build folder itself is a symlink out", async () => {
    const root = site();
    renameSync(join(root, "out"), join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(root, "out"));
    expect(await status(`${await start(join(root, "out"))}/index.html`)).toBe(404);
  });

  it("answers 400 to a path it can't decode and keeps serving", async () => {
    const url = await start(join(site(), "out"));
    expect(await status(`${url}/%E0%A4%A`)).toBe(400);
    expect(await status(`${url}/`)).toBe(200);
  });

  it.skipIf(process.getuid?.() === 0)("keeps serving after a file it can't read", async () => {
    const root = site();
    writeFileSync(join(root, "out", "locked.html"), "x");
    chmodSync(join(root, "out", "locked.html"), 0);
    const url = await start(join(root, "out"));
    expect(await status(`${url}/locked.html`)).not.toBe(200);
    expect(await status(`${url}/`)).toBe(200);
  });

  it("serves a build folder that only appears after it starts", async () => {
    const root = mkdtempSync(join(tmpdir(), "serve-"));
    const url = await start(join(root, "out"));
    expect(await status(`${url}/`)).toBe(404);
    mkdirSync(join(root, "out"));
    writeFileSync(join(root, "out", "index.html"), "built");
    expect(await status(`${url}/`)).toBe(200);
  });
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `pnpm --filter @nwplus/hotfix-jobs exec vitest run test/shot.test.ts`
Expected: the symlink tests get 200, the decode test crashes the worker, and the unreadable-file test throws an unhandled stream error.

- [ ] **Step 3: Implement**

At start: `base = join(realpathSync(dirname(resolve(dir))), basename(dir))`. Per request: decode in a try (400 on failure). For each candidate as today: `realpathSync` in a try (a missing file is skipped), keep the first whose real path starts with `base + sep` and is a file, and stream that real path with an `error` handler that ends the response. Add `// shortcut: a folder swapped for a symlink between the check and the read gets past it, fine while this user can read nothing secret`.

- [ ] **Step 4: Run them and see them pass**

Run: `pnpm --filter @nwplus/hotfix-jobs exec vitest run test/shot.test.ts`
Expected: PASS, the existing screenshot tests included.

- [ ] **Step 5: Proposed commit:** `fix: keep the build server inside the build folder`

---

### Task 4: The plan token on a pipe (C1)

**Files:**
- Modify: `jobs/src/model.ts:96-126` (`runClaude`)
- Modify: `jobs/src/agent.ts:26-56` (`agentEnv`), `:99-140` (`runAgent`)
- Modify: `.github/workflows/ticket.yml:297-306` (the "Agent, as the agent user" step)
- Test: Create `jobs/test/agent.test.ts`. Modify `jobs/test/workflows.test.ts`.

**Interfaces:**
- Produces: `runClaude(args: string[], input: string, opts?: { cwd?: string; timeoutMs?: number; env?: Record<string, string>; fd3?: number }): Promise<string>`. When set, `fd3` becomes the child's fd 3 (`stdio: ["pipe", "pipe", "pipe", fd3]`).
- Produces: `tokenPipe(fd = 0): number` in `agent.ts`. Returns `fd` when `fstatSync(fd).isFIFO()`, else throws `Error("the plan token has to come in on a pipe")`.
- Produces: `agentEnv(...)` on `HOTFIX_AUTH=subscription` sets `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3"` and never `CLAUDE_CODE_OAUTH_TOKEN`.
- `runAgent` on plan runs calls `tokenPipe()` before anything else and passes it as `fd3`. API and local runs pass nothing.

- [ ] **Step 1: Write the failing tests**

`jobs/test/agent.test.ts`:

```ts
const AGENT = new URL("../src/agent.ts", import.meta.url).pathname;
// A stand-in claude on PATH, in a folder of its own.
const fakeClaude = (script: string) => {
  const bin = mkdtempSync(join(tmpdir(), "claude-"));
  writeFileSync(join(bin, "claude"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return bin;
};

describe("the plan token", () => {
  it("never goes in the agent's env, only the descriptor Claude Code reads it from", () => {
    const env = agentEnv(
      { PATH: "/bin", HOTFIX_AUTH: "subscription", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-secret" },
      "",
    );
    expect(env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR).toBe("3");
    expect(JSON.stringify(env)).not.toContain("sk-ant-oat01-secret");
    const api = agentEnv({ PATH: "/bin", ANTHROPIC_BASE_URL: "https://w.test/anthropic" }, "grant");
    expect(api).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR");
  });

  it("only comes in on a pipe", () => {
    const dir = mkdtempSync(join(tmpdir(), "pipe-"));
    expect(() => tokenPipe(openSync(join(dir, "plain"), "w"))).toThrow(/pipe/);
    execFileSync("mkfifo", [join(dir, "fifo")]);
    // Read-write, so opening it doesn't wait for a writer.
    const fifo = openSync(join(dir, "fifo"), "r+");
    expect(tokenPipe(fifo)).toBe(fifo);
  });

  it("reaches Claude Code as fd 3", async () => {
    const bin = fakeClaude("cat /dev/fd/3");
    writeFileSync(join(bin, "token"), "tok-123");
    const out = await runClaude([], "", {
      env: { PATH: `${bin}:${process.env.PATH}` },
      fd3: openSync(join(bin, "token"), "r"),
    });
    expect(out).toBe("tok-123");
  });

  it("stops a plan run whose stdin isn't a pipe before Claude Code starts", () => {
    const dir = mkdtempSync(join(tmpdir(), "run-"));
    const mark = join(dir, "claude-ran");
    const bin = fakeClaude(`touch ${mark}`);
    writeFileSync(join(dir, "plain"), "");
    const run = `const { runAgent } = await import(${JSON.stringify(AGENT)});
      await runAgent({ prompt: "x", cwd: ${JSON.stringify(dir)}, reportDir: ${JSON.stringify(dir)},
        budgetUsd: 1, transcript: ${JSON.stringify(join(dir, "t.json"))} });`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", run], {
      stdio: [openSync(join(dir, "plain"), "r"), "pipe", "pipe"],
      env: { PATH: `${bin}:${process.env.PATH}`, HOTFIX_AUTH: "subscription" },
    });
    expect(r.status).not.toBe(0);
    expect(String(r.stderr)).toMatch(/has to come in on a pipe/);
    expect(existsSync(mark)).toBe(false);
  });
});
```

`jobs/test/workflows.test.ts`:

```ts
it("sends the plan token to the agent on a pipe, never through sudo's env", () => {
  const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
  const steps = (ticket.jobs[PLAN_JOB]?.steps ?? []) as { run?: string }[];
  const agent = steps.find((s) => /fix\.ts agent\b/.test(s.run ?? ""));
  expect(agent?.run).toMatch(/^printf '%s' "\$CLAUDE_CODE_OAUTH_TOKEN" \| sudo -n -H -u "\$AGENT_USER" /);
  for (const s of steps)
    expect(s.run?.match(/--preserve-env=(\S+)/)?.[1] ?? "").not.toContain(PLAN_TOKEN);
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `pnpm --filter @nwplus/hotfix-jobs exec vitest run test/agent.test.ts test/workflows.test.ts`
Expected: FAIL, since `tokenPipe` and `fd3` don't exist yet and the step still preserves the token.

- [ ] **Step 3: Implement**

`runClaude` gets `fd3`. `agentEnv` stops copying the token and sets the descriptor var on plan runs (update its comment: the token comes on fd 3). `tokenPipe` is added, and `runAgent` calls `const fd3 = process.env.HOTFIX_AUTH === "subscription" ? tokenPipe() : undefined` as its first line and passes it on. Nothing reads `process.stdin` anywhere in the jobs, and that has to stay true.

The workflow step becomes:

```yaml
        # The token goes in on stdin, which fix.ts hands to Claude Code unread as fd 3, so it's in no env.
        run: |
          printf '%s' "$CLAUDE_CODE_OAUTH_TOKEN" | sudo -n -H -u "$AGENT_USER" --preserve-env=PATH,CI,PLAYWRIGHT_BROWSERS_PATH,HOTFIX_AUTH,HOTFIX_BUILD_ENV \
            RUNNER_TEMP=/tmp/hotfix-agent-tmp node jobs/src/fix.ts agent "$REPORT" "$GITHUB_WORKSPACE/target"
```

If Task 1 bumped the version, change `CLAUDE_CODE_VERSION` here too.

- [ ] **Step 4: Run them and see them pass**

Run: `pnpm --filter @nwplus/hotfix-jobs exec vitest run`
Expected: PASS, the existing "gives the agent user its own temp folder through sudo" test included.

- [ ] **Step 5: Proposed commit:** `fix: hand the plan token to claude code on a pipe`

---

### Task 5: The agent's browser (B1)

**Files:**
- Modify: `jobs/package.json` (dependencies: `"@playwright/mcp": "0.0.86"`) and `pnpm-lock.yaml` (`pnpm install`)
- Modify: `jobs/src/agent.ts` (new exports below, `runAgent`)
- Modify: `.github/workflows/ticket.yml:196-199` (fix) and `:263-270` (fix-subscription)
- Test: `jobs/test/agent.test.ts`, `jobs/test/workflows.test.ts`

**Interfaces:**
- Consumes: `browserEnv(env)` from `shot.ts`, plus `runClaude(..., { fd3 })` and `tokenPipe()` from Task 4.
- Produces, in `agent.ts`:
  - `BROWSER_TOOLS: string[]`: `mcp__browser__browser_` plus each of navigate, navigate_back, click, hover, drag, type, press_key, select_option, fill_form, handle_dialog, snapshot, find, take_screenshot, resize, evaluate, wait_for, console_messages, network_requests, network_request, tabs, close, emulate_media (22).
  - `DENIED_TOOLS: string[]`: `mcp__browser__browser_run_code_unsafe`, `mcp__browser__browser_file_upload`, `mcp__browser__browser_drop`, `Read(//proc/**)`.
  - `browserServer(reportDir: string, iphone: boolean, env: NodeJS.ProcessEnv = process.env): { type: "stdio"; command: string; args: string[] }`.
  - `runAgent(o)` takes `iphone?: boolean`. It writes `<reportDir>/mcp.json` as `{ mcpServers: { browser: browserServer(o.reportDir, !!o.iphone) } }`, passes `--mcp-config <that file>`, adds `...BROWSER_TOOLS` after `...ALLOWED_TOOLS` under `--allowedTools`, and adds `--disallowedTools ...DENIED_TOOLS`. Each list flag is followed by another flag (both take several values). `tokenPipe()` stays its first call.

`browserServer` returns `command: "/usr/bin/env"` and these args, in this order:

1. `-i -C <reportDir>`: nothing from Claude Code's env reaches the browser, and named files land in the report folder.
2. `KEY=value` for each of `browserEnv(env)` (PATH, HOME, TMPDIR, LANG) and `PLAYWRIGHT_BROWSERS_PATH`, only those that are set.
3. `process.execPath`, then the MCP's `cli.js`: `join(dirname(createRequire(import.meta.url).resolve("@playwright/mcp/package.json")), "cli.js")` (the package exports only `.` and `./package.json`).
4. `--headless --isolated --sandbox --ignore-roots --no-webmcp --output-dir <reportDir>/browser --file-paths absolute`.
5. Last: `--browser webkit --device "iPhone 15"` for iPhone reports, `--browser chromium` otherwise.

- [ ] **Step 1: Write the failing tests**

```ts
describe("the agent's browser", () => {
  const secrets = {
    ANTHROPIC_API_KEY: "sk-ant-api03-x",
    CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x",
    GH_TOKEN: "ghs_x",
    HOTFIX_BUILD_ENV: "NEXT_PUBLIC_X=1",
  };
  const env = { PATH: "/usr/bin", HOME: "/home/a", LANG: "C.UTF-8", PLAYWRIGHT_BROWSERS_PATH: "/opt/ms-playwright", ...secrets };

  it("starts with a clean env, in the report folder, with Chromium's sandbox on", () => {
    const s = browserServer("/r", false, env);
    expect(s.command).toBe("/usr/bin/env");
    expect(s.args.slice(0, 3)).toEqual(["-i", "-C", "/r"]);
    const set = s.args.filter((a) => /^[A-Z_]+=/.test(a)).map((a) => a.split("=")[0]);
    expect(set).toEqual(["PATH", "HOME", "LANG", "PLAYWRIGHT_BROWSERS_PATH"]);
    for (const v of Object.values(secrets)) expect(JSON.stringify(s)).not.toContain(v);
    expect(s.args).toEqual(
      expect.arrayContaining(["--headless", "--isolated", "--sandbox", "--ignore-roots", "--no-webmcp"]),
    );
    expect(s.args[s.args.indexOf("--output-dir") + 1]).toBe("/r/browser");
    for (const f of ["--no-sandbox", "--caps", "--allow-unrestricted-file-access", "--allowed-origins", "--config"])
      expect(s.args).not.toContain(f);
    expect(s.args.slice(-2)).toEqual(["--browser", "chromium"]);
  });

  it("uses WebKit with the iPhone profile for iPhone reports", () => {
    expect(browserServer("/r", true, env).args.slice(-4)).toEqual(["--browser", "webkit", "--device", "iPhone 15"]);
  });

  it("allows the browser's core tools and keeps the risky ones from the model", () => {
    expect(BROWSER_TOOLS).toHaveLength(22);
    for (const t of BROWSER_TOOLS) expect(t).toMatch(/^mcp__browser__browser_[a-z_]+$/);
    expect(DENIED_TOOLS).toEqual([
      "mcp__browser__browser_run_code_unsafe",
      "mcp__browser__browser_file_upload",
      "mcp__browser__browser_drop",
      "Read(//proc/**)",
    ]);
    expect(BROWSER_TOOLS.filter((t) => DENIED_TOOLS.includes(t))).toEqual([]);
  });
});
```

`jobs/test/workflows.test.ts`:

```ts
it("installs the browser's own Chromium and WebKit wherever the agent runs", () => {
  const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
  for (const name of ["fix", PLAN_JOB])
    expect(JSON.stringify(ticket.jobs[name])).toMatch(/playwright-mcp install-browser chromium webkit/);
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `pnpm --filter @nwplus/hotfix-jobs exec vitest run test/agent.test.ts test/workflows.test.ts`
Expected: FAIL, since the exports don't exist yet.

- [ ] **Step 3: Implement**

`pnpm --filter @nwplus/hotfix-jobs add @playwright/mcp@0.0.86 --save-exact`, then the exports above and the `runAgent` changes. In both fix jobs, the line after `playwright install --with-deps chromium webkit` becomes `pnpm --filter @nwplus/hotfix-jobs exec playwright-mcp install-browser chromium webkit`. On plan runs it installs into `/opt/ms-playwright` through the job's env, and on API runs into the runner's own cache.

- [ ] **Step 4: Run them and see them pass**

Run: `pnpm --filter @nwplus/hotfix-jobs exec vitest run`
Expected: PASS.

- [ ] **Step 5: Drive the real server once, on the Mac**

Run `pnpm --filter @nwplus/hotfix-jobs exec playwright-mcp install-browser chromium webkit`. Then write a scratch script (in the scratchpad, not committed) that spawns `browserServer(reportDir, false)` exactly as Claude Code would and speaks MCP over its stdio, one JSON-RPC message per line: `initialize`, `notifications/initialized`, `tools/list`, then `tools/call` for `browser_navigate` to a `serve()` URL and for `browser_take_screenshot` with `filename: "<reportDir>/shots/before-393x852.png"`.

Expected: `tools/list` has every name in `BROWSER_TOOLS` and the three denied ones (so the names are right for 0.0.86), the PNG lands in `<reportDir>/shots/`, any auto-named output lands in `<reportDir>/browser/`, and the checkout gets nothing. Repeat with `iphone: true`. Print the absolute path of each screenshot. If `--browser chromium` can't find a browser, check what `install-browser chromium` put in the browsers folder and match the two.

- [ ] **Step 6: Proposed commit:** `feat: give the agent a browser it can drive`

---

### Task 6: Serve the build to the browser, and tell the agent

**Files:**
- Modify: `jobs/src/prompt.ts:44-90` (helpers, `{{LOCAL_URL}}`)
- Modify: `jobs/src/fix.ts:45-68` (`runAgentStep`) and `:491` (`sendShots`)
- Modify: `playbooks/global.md` (Tools), `playbooks/site-bug.md` (sections 1 and 4)
- Modify: `jobs/test/triage.test.ts` (each `assemblePrompt` call gets `localUrl: "http://127.0.0.1:1"`)
- Test: Create `jobs/test/fix-agent.test.ts`

**Interfaces:**
- Consumes: `serve(dir)` (Task 3), `runAgent(o)` with `iphone` (Task 5).
- Produces, in `prompt.ts`:
  - `reportViewport(viewport: string | null): string`, which returns `viewport ?? "393x852"`. Used by `assemblePrompt` and `sendShots`.
  - `iphoneReport(t: Pick<PromptTicket, "browser" | "text" | "device">): boolean`: today's inline rule in `assemblePrompt`, moved unchanged. Used by `assemblePrompt` (`BROWSER_NOTE`) and `runAgentStep`.
  - `assemblePrompt(o)` takes `localUrl: string` and fills `{{LOCAL_URL}}`.
- Produces, in `fix.ts`: `runAgentStep(o): Promise<AgentRun>` (now async, same params). It starts `serve(join(o.cwd, o.area.build.out))` before the prompt, passes `localUrl` and `iphone: iphoneReport(o.ticket)`, and in `finally` calls `server.close()` and `server.closeAllConnections()` (Chromium keeps sockets open). `sendShots` uses `shotPairs(shots, reportViewport(job.ticket.viewport))`.

- [ ] **Step 1: Write the failing tests**

`jobs/test/fix-agent.test.ts`, with `runAgent` swapped for one that records what it got:

```ts
const seen = vi.hoisted(() => ({ prompt: "", iphone: undefined as boolean | undefined, page: "" }));
vi.mock("../src/agent.ts", async (real) => ({
  ...(await real<typeof import("../src/agent.ts")>()),
  runAgent: async (o: { prompt: string; iphone?: boolean }) => {
    seen.prompt = o.prompt;
    seen.iphone = o.iphone;
    const url = o.prompt.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    seen.page = url ? await (await fetch(`${url}/`)).text() : "";
    return { ok: true, cost: 0, turns: 1, error: null };
  },
}));

const target = getTarget("nwhacks-2027");
const ticket = (o: Partial<PromptTicket> = {}): PromptTicket => ({
  id: "abc123", kind: "site-bug", sections: ["faq"], summary: "faq cut off", text: "faq is cut off",
  device: null, browser: null, viewport: null, forced: false, ...o,
});
const step = (t: PromptTicket) => {
  const cwd = mkdtempSync(join(tmpdir(), "checkout-"));
  mkdirSync(join(cwd, "out"));
  writeFileSync(join(cwd, "out", "index.html"), "built");
  const reportDir = mkdtempSync(join(tmpdir(), "report-"));
  return runAgentStep({
    target, area: target.areas[0] as Area, ticket: t, cwd, reportDir,
    images: [], frame: null, transcript: join(reportDir, "t.json"),
  });
};

it("serves the build folder to the browser for the whole run, and says where", async () => {
  await step(ticket());
  expect(seen.page).toBe("built");
  expect(seen.prompt).not.toMatch(/\{\{[A-Z_]+\}\}/);
  const url = seen.prompt.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  expect(await fetch(`${url}/`).then(() => "open", () => "closed")).toBe("closed");
});

it("starts WebKit for an iPhone report even when only the text says Safari", async () => {
  await step(ticket({ text: "the faq is cut off on safari" }));
  expect(seen.iphone).toBe(true);
  await step(ticket());
  expect(seen.iphone).toBe(false);
});

it("posts the pair at the viewport the agent was told, 393x852 when the report gave none", () => {
  const shots = ["1440x900", "393x852"].flatMap((v) => [`/r/shots/before-${v}.png`, `/r/shots/after-${v}.png`]);
  expect(shotPairs(shots, reportViewport(null))[0]?.size).toBe("393x852");
  expect(shotPairs(shots, reportViewport("1440x900"))[0]?.size).toBe("1440x900");
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `pnpm --filter @nwplus/hotfix-jobs exec vitest run test/fix-agent.test.ts`
Expected: FAIL, since there's no URL in the prompt and `reportViewport` isn't exported yet.

- [ ] **Step 3: Implement the code**

As in Interfaces, and add `localUrl` to every `assemblePrompt` call in `jobs/test/triage.test.ts`.

- [ ] **Step 4: Change the playbooks**

These are the only wording changes. Every other line stays as it is. No line in `global.md`, `site-bug.md` or the nwhacks-2027 area notes exists only because the agent couldn't interact, so nothing is removed.

`playbooks/global.md`, Tools, a new bullet after "Screenshots":

```markdown
- Browser: the `browser_*` tools drive a real browser, already the right one for this report (WebKit with the iPhone profile for iPhone reports, Chromium otherwise). The local build is served at {{LOCAL_URL}}, straight from `{{OUT}}/`, so after a rebuild just navigate to it again. Use it to get the page into the state the report describes: click, hover, type, press keys, step through carousels and popups, and scroll with `browser_evaluate` (`window.scrollBy(0, 600)`) or PageDown. The snapshot shows which element is which, and the console and network requests show what failed to load. Save screenshots only to `{{REPORT_DIR}}/shots/`, with absolute paths.
```

`playbooks/site-bug.md`, section 1. Insert this as step 2 and renumber the rest:

```markdown
2. Open {{LOCAL_URL}} in the browser at {{VIEWPORT}} (`browser_resize`) and get to the state the report describes: the slide, the open popup, the scroll position (scroll up and down for scroll bugs). Find the reported element in the snapshot before you read any code, then trace it to its component.
```

At the end of the old step 2 ("Screenshot the section at the report's viewport..."), append: `If the bug only shows after an interaction, take this one with the browser instead, in that state.`

Section 4, a new step 2 after "Rebuild and serve `{{OUT}}/` again.", with the rest renumbered:

```markdown
2. Repeat the steps that reproduced it in the browser. If the bug needed an interaction, take `after-{{VIEWPORT}}.png` with the browser, in the same state.
```

- [ ] **Step 5: Run everything**

Run: `pnpm lint && pnpm typecheck && pnpm test`
Expected: PASS.

- [ ] **Step 6: Proposed commit:** `feat: serve the build to the agent's browser and tell it how to use it`

---

### Task 7: Say when a plan token stops working

**Files:**
- Modify: `jobs/src/agent.ts` (`tokenRefused`, both failure paths in `runAgent`)
- Modify: `jobs/src/publish.ts:102-128` (`planLimit`) and `:200-202`
- Test: `jobs/test/agent.test.ts`, `jobs/test/jobs.test.ts` (the publish describe)

**Interfaces:**
- Consumes: the lines Task 1 saved from `dummy.txt` and `empty.txt`.
- Produces: `tokenRefused(text: string): boolean` in `agent.ts`. Start from 2.1.325's own wording and add Task 1's lines: `/OAuth token (?:has been )?revoked|Login expired|Invalid auth token|Not logged in|Authentication required|Failed to authenticate|authentication_error/i`.
- `runAgent` on plan runs, in the catch path and the `is_error` path, after the usage-limit check (a limit wins): `{ ok: false, cost: 0, turns, error: "plan token refused", limit: null }`.
- `planLimit(t: Ticket, mode: Inputs["mode"], resets: string | null, refused = false)`. With `refused`, the PATCH error is `"plan token refused"` and the text is the copy below, with the same buttons. publish calls it when `t.auth === "subscription" && !result.agent_ok && result.agent_error === "plan token refused"`, before the generic failure.
- Copy (Mackenzie may reword): `${name}'s Claude plan token was refused, so it has expired or been revoked. They can reconnect it (setup step 12) and press again, or use your own plan.`

- [ ] **Step 1: Write the failing tests**

```ts
it("knows Claude Code's words for a token it can't use", () => {
  // Task 1's exact lines from 2.1.321 go first in this list.
  for (const t of ["OAuth token revoked · Please run /login", "Not logged in · Please run /login"])
    expect(tokenRefused(t)).toBe(true);
  expect(tokenRefused("Claude AI usage limit reached|1764612000")).toBe(false);
  expect(tokenRefused("TypeError: cannot read property of undefined")).toBe(false);
});
```

In `jobs/test/jobs.test.ts`, next to `limited`:

```ts
const refused = () =>
  new Response(JSON.stringify({
    patch: "", summary: "", agent_ok: false, agent_error: "plan token refused",
    agent_limit: null, gate_ok: false, gate_reasons: [],
  }));

it("asks the presser to reconnect when their plan token was refused, and leaves the ticket waiting", async () => {
  on("GET", /\/api\/tickets\/abc123$/, () =>
    ticket({ state: "running", branch: "hotfix/x-abc123", inputs, auth: "subscription", plan_owner: "U0OWNER002" }));
  on("GET", /\/api\/tickets\/abc123\/result$/, () => refused());
  on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
  on("POST", /users\.info/, () => ({ ok: true, user: { profile: { display_name: "Sam" } } }));
  await publish("abc123", checkout());
  expect(sent("PATCH", /\/api\/tickets\/abc123$/)[0]?.body).toEqual({ state: "routed", error: "plan token refused" });
  const msg = sent("POST", /chat\.postMessage/).map(slackArgs)[0];
  expect(msg?.text).toBe(
    "Sam's Claude plan token was refused, so it has expired or been revoked. They can reconnect it (setup step 12) and press again, or use your own plan.",
  );
  expect(msg?.blocks).toContain("fix_subscription");
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `pnpm --filter @nwplus/hotfix-jobs exec vitest run test/agent.test.ts test/jobs.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** as in Interfaces.

- [ ] **Step 4: Run them and see them pass**

Run: `pnpm --filter @nwplus/hotfix-jobs exec vitest run`
Expected: PASS, the usage-limit tests unchanged.

- [ ] **Step 5: Proposed commit:** `feat: ask a lead to reconnect when their plan token stops working`

---

### Task 8: Reserve screenshots at what they cost

**Files:**
- Modify: `worker/src/grants.ts:211-216` (`Body` gets `messages?: unknown`) and `:395-396`
- Test: `worker/test/worker.test.ts` (the "Anthropic proxy" describe)

**Interfaces:**
- Produces: `IMAGE_TOKENS = 5000` and `imageBlocks(v: unknown): { count: number; chars: number }`, a walk over `body.messages` that counts every block with `type: "image"` and `source.type: "base64"`, inside `tool_result` content too, and sums the length of their `data`. Module-private.
- The reservation becomes `(maxTokens * out + ((forward.length - img.chars) / 3 + img.count * IMAGE_TOKENS) * inp) / 1e6`.
- Comment: the most one image costs on the proxy's models (Claude Opus 5.5's high-resolution tier caps one at 4784 tokens), rounded up so it never undercounts.

- [ ] **Step 1: Write the failing test**

```ts
it("reserves a fixed amount per screenshot, not its base64's length", async () => {
  const { app, grant, settle, setSse } = await setup();
  // No final usage, so the whole reservation is what gets charged.
  setSse(stream(1000, 0, "claude-opus-5-5", false));
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(300_000) } };
  await (
    await call(app, await grant(), {
      max_tokens: 1000,
      messages: [{ role: "user", content: [image, { type: "tool_result", tool_use_id: "t1", content: [image] }] }],
    })
  ).text();
  await settle();
  const g = (await env.DB.prepare("select spent from grants").first()) as { spent: number };
  // By length the two images alone reserve 200k tokens ($0.80). At 5000 each it's $0.04, plus $0.02 of output.
  expect(g.spent).toBeGreaterThan(0.06);
  expect(g.spent).toBeLessThan(0.1);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @nwplus/hotfix-worker test`
Expected: FAIL with spent around 0.82.

- [ ] **Step 3: Implement** as in Interfaces.

- [ ] **Step 4: Run it and see it pass**

Run: `pnpm --filter @nwplus/hotfix-worker test`
Expected: PASS, the CPU tests (`cpu.node.test.ts`) included.

- [ ] **Step 5: Deploy, once Mackenzie says so**

Ask first. Then run `pnpm --filter @nwplus/hotfix-worker run deploy` and give the deployed version id.

- [ ] **Step 6: Proposed commit:** `fix: reserve screenshots at what they cost, not their size`

---

### Task 9: End-to-end check, doc suggestions, hand-off

**Files:**
- Modify: `planning/NEXT.md` (the first-run checklist; Task 1's findings are already there)
- Suggested edits only, not applied: `docs/runbook.md`, `docs/setup.md`, `docs/add-a-target.md`, `planning/NEXT.md` item 7

- [ ] **Step 1: The whole suite**

Run: `pnpm lint && pnpm typecheck && pnpm test`
Expected: PASS. Paste the counts in the hand-off.

- [ ] **Step 2: A plan run's agent step in Docker, with a dummy token**

Use a privileged `ubuntu:24.04` container with the bot mounted, Node 24, Claude Code at the pin, `pnpm install`, `playwright-mcp install-browser chromium webkit`, user `agent`, a report folder whose `job.json` is a nwhacks-2027 site-bug ticket, and a checkout with `out/index.html`. Run the workflow's command with `HOTFIX_AUTH=subscription`: `printf '%s' 'sk-ant-oat01-DUMMY-not-a-token' | sudo -n -H -u agent --preserve-env=PATH,HOTFIX_AUTH node jobs/src/fix.ts agent <report> <checkout>`. Meanwhile, as root, loop `grep -l DUMMY-not-a-token /proc/[0-9]*/environ` until it exits.

Expected: the loop finds nothing. `<report>/prompt.md` has the local URL and no `{{`, `<report>/mcp.json` matches Task 5, and `<report>/agent.json` says `"error": "plan token refused"`. Then rerun with `</dev/null` in place of the pipe. Expected: it stops with "the plan token has to come in on a pipe" before Claude Code starts.

- [ ] **Step 3: `planning/NEXT.md`: what to check on the first real plan run**

- The "agent user and its egress allowlist" step prints `sandbox ready`.
- The build fetches Google Fonts.
- On a ticket like 22cjje (tray popup) or dgd2fu (last sponsor slide), the agent opens the popup or clicks through, and the Slack before and after shots show that state.
- Turns used, against the cap of 80.
- Chromium's sandbox started (no sandbox error in the transcript).
- API-key runs wait for the agent key in the Worker before their first real check.

- [ ] **Step 4: Suggested doc edits, in Mackenzie's voice**

Read `~/Hermes/corpus/voice/voice-profile.md` first. Put each edit in the hand-off as a before and after, not applied:

- `docs/runbook.md:15` and `docs/setup.md:141` (step 12, item 5): rotation per the design's "Rotation for an always-on bot". A token lasts until it expires (a year) or its lead steps down. Rotate at once on a report aimed at the bot, a gate refusing a token-shaped line, a compromised machine or password manager, or a nwPatch admin leaving. No "after launch week".
- `docs/runbook.md:21` and `docs/setup.md:155-159`: the agent can no longer read the token at all (it's in no env, and Read on `/proc` is denied), and unlisted names don't resolve, so DNS is closed. The Anthropic-API and token-in-the-patch paths stop applying, since both needed the agent to read the token. Keep "read the report before you press", and give the new rotation triggers.
- `docs/runbook.md:19` and `docs/setup.md:151`: `egress` entries cover subdomains.
- `docs/add-a-target.md`: an `egress` bullet, since the field isn't described there. It lists the hosts the build and the local shots need on plan runs, subdomains included. Anthropic, the Worker, npm, GitHub and the site's own URLs are always on it.
- `planning/NEXT.md:49` (You, item 7): drop "Rotate after launch week" and point at the runbook's Rotate keys section.
- Wherever `pnpm local` is set up: the MCP's browsers need `pnpm --filter @nwplus/hotfix-jobs exec playwright-mcp install-browser chromium webkit` once.

- [ ] **Step 5: Propose the commit split and stop**

List Tasks 2 to 8's proposed messages in order, plus `docs: plan the agent browser work` for the two planning files. Stage nothing until Mackenzie asks, then follow the staging rule (stage, `git diff --cached --stat`, one lowercase message, wait).

- [ ] **Step 6: Hand-off, ending with "next steps: you / me"**

You: apply or reword the doc edits, commit and push, deploy the Worker if Task 8 is still waiting, then press "Fix with my Claude plan" on a ticket like 22cjje or dgd2fu. Me: read that run against Step 3's list, then brainstorm project 2 (platform as a target).
