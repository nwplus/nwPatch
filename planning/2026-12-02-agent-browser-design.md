# Agent browser, DNS-aware egress and the plan token

2026-12-02. Approved by Mackenzie on 2026-12-02. The build steps are in `planning/2026-12-02-agent-browser-plan.md`. The first of two projects: platform as a target comes next and gets its own design (its runs need this egress and browser too).

## Why

At the nwHacks 2027 launch the fix agent was mostly blind. Of the 10 agent runs in D1, 6 couldn't build the site or start Chromium. The Dec 1 fixes (0e408fa) cleared the install and Chromium problems, but three runs since then (umvrjs, 22cjje, zudxsh) still couldn't build because next/font couldn't reach Google Fonts, while abjd9b built fine minutes before two of them. That fits the resolve-once allowlist in `scripts/agent-sandbox.sh`: hosts become IPs once, at setup, and Google's font servers change IPs.

On top of that, the agent's only browser tool, `jobs/src/shot.ts`, takes still screenshots. It couldn't click to the last sponsor slide (dgd2fu), open the tray popup (22cjje) or scroll up and down the garage (umvrjs), so it checked those in the code or guessed.

The plan token has a problem of its own. On plan runs it reaches `fix.ts agent` through `sudo --preserve-env` and Claude Code through `CLAUDE_CODE_OAUTH_TOKEN`, so it sits in both environments, and any process of the agent user can read another's `/proc/<pid>/environ`. The runbook already assumes a crafted report could get the agent to leak it, and leans on a lead reading the report, the gates, and rotating "after launch week". The browser and the local server below would add more ways to reach it. And the bot is becoming a general-purpose, always-on bot, so rotation tied to one launch no longer fits.

This gives the agent a build that works and a browser it can drive, like an agent in T3 Code, and puts the plan token out of its reach. How fixes start doesn't change: a lead's plan press, or `risk: auto` once the agent key is in the Worker.

## Goals

- The agent's build reaches every host in the area's `egress` list for the whole run, even when a host's IPs change.
- Hosts not on the list still don't resolve and can't be reached by the agent user.
- The agent can drive a real browser for the whole run: the local build or the deployed site, clicking, hovering, typing, scrolling, stepping through carousels and popups, reading the page snapshot and the console and network logs, and taking screenshots.
- A bug that only shows after an interaction gets its before and after shots in that state.
- The playbooks tell the agent to reproduce by interacting, and to find the element in the page before tracing it to its component.
- Runs on the club's key can use the browser without the Worker refusing them over screenshots.
- On plan runs the token is in no environment, command line or file the agent user can reach, and only Claude Code ever reads it.
- Plan token rotation fits an always-on bot.

## Non-goals

- Platform as a target (project 2).
- Loosening the agent's shell allowlist (pipes, curl, `&&`).
- An egress allowlist on API-key runs. They have no agent user today and keep working as they do.
- Changing budgets, the turn cap or the model. Recent runs took 5 to 43 turns against a cap of 80; look at the first browser runs before touching it.
- Recording video or traces of runs.
- Shorter-lived plan tokens. `claude setup-token` makes 1-year tokens and has no option to shorten them.

## Anti-goals (a failure even if it works)

- The browser getting a tool that runs code in its own Node process (`browser_run_code_unsafe`) or reads local files (`browser_file_upload`, `browser_drop`), or Chromium's sandbox turned off outside Claude Code's sandbox.
- The local server handing out anything outside the build folder, like a symlink into `/proc` or the agent user's home.
- Browser output landing in the target checkout. `inspect()` in the gate runs `git add --all`, so a stray PNG or a `.playwright-mcp/` folder would fail every fix (binary file, dot path).
- The plan token in any environment, command line or file the agent user can read, any secret reaching the browser's processes, or a new secret in a job that runs the agent.
- Names the agent tried to resolve printed into the public Actions log. A prompt-injected agent could use that to leak text.

## Constraints

- Plan runs (`fix-subscription`) run Claude Code and the build as `hotfix-agent`, a user with no sudo whose traffic `agent-sandbox.sh` limits. Claude Code runs the agent's shell commands in its own bubblewrap sandbox. This design assumes it starts MCP servers outside that sandbox, as its own children running as the agent user, so the egress rules cover them and the shell sandbox doesn't. The builder confirms that first (below).
- Any process of the agent user can read another's `/proc/<pid>/environ`. Reading another's memory takes a ptrace attach, which Ubuntu's default (`kernel.yama.ptrace_scope=1`) only allows from the process's own ancestors.
- Claude Code can read the token from a file descriptor named by `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR`. In 2.1.325, for a pipe it reads `/dev/fd/<n>` to the end once, keeps the token in memory, and writes it to disk only when `CLAUDE_CODE_REMOTE` is set. A socket takes another branch that may look for a file instead, and Node's own `stdio: "pipe"` gives the child a socket, so the descriptor has to be a plain pipe. The bot pins 2.1.321.
- `claude setup-token` makes a token that lasts a year.
- API-key runs (`fix`) run as the runner user with no egress limits. There, the browser's tool list and Chromium's sandbox are what keep it in line.
- The Worker's `/anthropic` proxy refuses only `mcp_servers` and typed server tools (`worker/src/grants.ts:368`), so local MCP tools pass as ordinary tools. But it reserves `request length / 3` input tokens per call (`grants.ts:396`), and base64 images make that a big overestimate.
- `@playwright/mcp` releases pin Playwright alphas (0.0.86 uses 1.66.0-alpha-2026-11-18), never the jobs' `playwright` 1.65.0, so the MCP's browsers are installed with the MCP's own Playwright. On Linux it turns Chromium's sandbox off unless told otherwise, and it only writes named files inside its working folder or its output folder.
- No dependency cache anywhere (`jobs/test/workflows.test.ts`).
- `--strict-mcp-config` stays, so only the bot's MCP config loads, never one from the target repo.
- Ubuntu 24.04 runners resolve through systemd-resolved on 127.0.0.53.

## Approaches

Egress:

- **A1, picked: DNS-aware allowlist.** dnsmasq answers only for listed hosts and adds each answer's IPs to a firewall set as it resolves them. Every tool works unchanged, new IPs are allowed as they're resolved, and unlisted names don't resolve, which also closes DNS as a way out. Costs two apt packages and some shell.
- A2: an allowlisting HTTPS proxy. Same effect plus a log of blocked hosts, but every tool has to be pointed at it (pnpm, Node's fetch, Chromium, Claude Code), and anything that ignores the proxy fails.
- Dropped: widening the IP list (Google's published ranges, or re-resolving in a loop). It breaks again on the next CDN.

Browser:

- **B1, picked: Playwright MCP.** The same browser tools as in T3 Code. Off the shelf, the agent decides as it goes, and the snapshot shows it which element to trace. Costs more tokens per run, and adds a process outside Claude Code's shell sandbox, hence the tool list below.
- B2: steps in shot.ts (click, scroll, hover, wait). Cheap and stays inside the sandbox, but the agent can't react between steps and still can't read the page.

Plan token:

- **C1, picked: hand it over on a pipe.** The workflow pipes the token into `fix.ts`, which passes that pipe to Claude Code unread. The token is never in an environment, so the whole class of `/proc/<pid>/environ` leaks goes, whatever runs beside the agent later.
- Closing each way in one at a time (the first draft of this doc). Kept as backups, but on its own it misses the next tool that runs outside the shell sandbox.
- Dropped: a local proxy that swaps a dummy key for the real token. It means rewriting Claude Code's sign-in headers, which Anthropic has blocked third-party tools for, so it puts the lead's account at risk.

## Design

### A1: DNS-aware egress for the agent user

In `scripts/agent-sandbox.sh`, replacing the resolve-once loop and its `shortcut:` comment:

1. Install `dnsmasq-base` (the binary only, so no system service fights systemd-resolved for port 53) and `ipset`, in the step that already installs bubblewrap and socat.
2. Write a dnsmasq config from the hosts file. Each host, and its subdomains, is forwarded to 127.0.0.53, and its answers are added to an IPv4 set. Every other name gets NXDOMAIN. AAAA answers are filtered out. dnsmasq listens only on a loopback address systemd-resolved doesn't use, started by the script.
3. Firewall for the agent's uid: loopback and established traffic stay allowed. All its port 53 traffic (udp and tcp, any destination) is redirected to dnsmasq. tcp 80 and 443 are allowed to addresses in the set, and everything else is rejected. IPv6 gets loopback and established only.
4. A self-check at the end, as the agent user: a listed host resolves and connects, an unlisted name doesn't resolve, an unlisted IP is refused, and `kernel.yama.ptrace_scope` is at least 1. Any failure exits non-zero, so the job stops before the agent runs. It prints pass or fail, never the names tried.

`egress` entries now cover subdomains (`github.com` allows `api.github.com`). Update the `egress` comment in `targets/src/schema.ts`. `docs/add-a-target.md` doesn't describe `egress` yet, so it gets a suggested line.

### B1: the agent's browser

- `@playwright/mcp` goes in jobs' dependencies at a pinned version, so the lockfile pins its Playwright too.
- Both fix jobs install the MCP's Chromium and WebKit with the MCP's own Playwright, beside the ones shot.ts uses: `PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright` on plan runs, the default cache on API-key runs.
- `fix.ts agent` starts the existing `serve()` on the target's build folder (`area.build.out`) before Claude Code starts and closes it after. It runs outside the shell sandbox, where the browser can reach it, and reads from disk on every request, so a rebuild shows on reload. Its URL goes into the prompt as `{{LOCAL_URL}}`.
- `serve()` resolves symlinks and sends a file only if its real path is inside the build folder, under the checkout's real path as it was when the server started. Anything else is a 404, including `out/` itself turned into a symlink. (My call, from the review. With the plan token off every environment it's a backup, but the server should never hand out files from outside the build anyway. shot.ts's `--serve` uses the same function and gets the fix too.)
- `agent.ts` writes an MCP config into the report folder and passes it with `--mcp-config`. One server, named `browser`: headless, isolated, `--sandbox` (Chromium's sandbox on), `--output-dir` in the report folder, no `--caps`, the default snapshot mode. WebKit with the "iPhone 15" device for iPhone reports and Chromium otherwise, the same rule as `BROWSER_NOTE` in `prompt.ts`.
- The server starts through `env -i -C <report folder>` with only PATH, HOME, TMPDIR, LANG and PLAYWRIGHT_BROWSERS_PATH (the list `browserEnv()` keeps for shot.ts, plus the browsers' folder). That keeps anything Claude Code passes to MCP servers out of the browser, and makes the report folder its working folder, so named files can't land in the checkout. If the MCP would still take Claude Code's roots (the checkout) as its workspace, tell it to ignore them.
- `--allowedTools` adds the browser's tools by name. That's its whole core set except three: navigate, navigate_back, click, hover, drag, type, press_key, select_option, fill_form, handle_dialog, snapshot, find, take_screenshot, resize, evaluate, wait_for, console_messages, network_requests, network_request, tabs, close, emulate_media. `--disallowedTools` names `browser_run_code_unsafe`, `browser_file_upload` and `browser_drop`, so they never reach the model. It also gets `Read(//proc/**)`, a backup for the plan token change below. (My call.)
- No `--allowed-origins`. Playwright says it isn't a security boundary, and on plan runs the egress list is.
- There's no scroll tool, so the playbook says to scroll with `browser_evaluate` (`window.scrollTo` or `scrollBy`) or PageDown.
- `sendShots` picks the Slack pair with the same fallback viewport as the prompt (393x852 when the ticket has none), from one shared helper in `prompt.ts`. Today it passes the raw viewport, so a ticket without one posts the 1440x900 pair instead of the shots taken at the viewport the agent was told to use. (My call, from the review.)

### C1: the plan token on a pipe

- In `fix-subscription`, the "Agent, as the agent user" step pipes the token in: `printf '%s' "$CLAUDE_CODE_OAUTH_TOKEN" | sudo -n -H -u "$AGENT_USER" --preserve-env=... node jobs/src/fix.ts agent ...`, with the token dropped from `--preserve-env`. `printf` is a shell builtin, so the token is never in a command line, and sudo's `env_reset` keeps it out of the agent user's processes.
- `fix.ts agent`, on plan runs (`HOTFIX_AUTH=subscription`), checks that its stdin is a pipe, then passes that descriptor to Claude Code as fd 3 without reading it, with `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR=3`. A stdin that isn't a pipe fails the step before Claude Code starts. `fix.ts` never holds the token.
- `runClaude` takes an optional inherited descriptor for the child's fd 3 (`stdio: ["pipe", "pipe", "pipe", 0]`). `agentEnv` stops copying `CLAUDE_CODE_OAUTH_TOKEN`.
- Claude Code reads the pipe to the end before its first model call, so by the time the agent's first command runs there's nothing left in it.
- The `Read(//proc/**)` rule and the `serve()` symlink check stay as backups.

### Rotation for an always-on bot

- A plan token lasts until it expires (a year) or the lead steps down, whichever comes first. Stepping down runs setup.md's offboarding: out of `PLAN_OWNERS`, their `claude-plan-<id>` environment deleted, the token revoked.
- Rotate right away when a report looks aimed at the bot, a gate refuses a token-shaped line, the lead's machine or password manager is compromised, or anyone with admin on nwplus/nwPatch leaves (an admin can push a workflow that reads an environment secret).
- No calendar rotation on top.
- When a plan run fails because the token expired or was revoked, the bot says so in the ticket thread and asks the owner to reconnect (setup step 12). It matches Claude Code's error the way `usageLimit()` matches its usage-limit text.
- Docs: the "after launch week" lines in `docs/runbook.md` (Rotate keys, and the sandbox paragraph) and `docs/setup.md` (step 12 and the paragraph after it), and item 7 of the You list in `planning/NEXT.md`. The runbook's sandbox paragraph changes too: the agent can no longer read its own token, and A1 closes DNS. The new wording goes to Mackenzie as suggested edits.

### API-key runs: the proxy's reservation

The Worker reserves `request length / 3` input tokens for every call. A screenshot costs Claude at most a couple of thousand tokens, but its base64 reserves tens of thousands. With a few in context, every call reserves more than the $3 job cap and gets refused. Read on PNGs already does this; the browser does it far more. In `grants.ts`, count each image block in the request (tool results included) at a fixed per-image estimate instead of its base64 length. The estimate is the most one image can cost on the proxy's models, so it never undercounts. Needs a Worker deploy. (My call, from the review. If you'd rather keep this project to the jobs, it becomes a NEXT.md line to do before `risk: auto` comes back.)

### Playbooks

- `global.md`, Tools: what the browser is for, `{{LOCAL_URL}}`, and that screenshots and snapshot files go only to `{{REPORT_DIR}}/shots` with absolute paths.
- `site-bug.md`, Reproduce: open the local build in the browser at the report's viewport, get to the state the report describes (the slide, the popup, the scroll position, and up and down for scroll bugs), and find the element in the snapshot before reading code. If the bug only shows after an interaction, take `before-{{VIEWPORT}}.png` in that state with the browser. The other viewports stay on shot.ts.
- `site-bug.md`, Verify: repeat the same steps after the fix, and take `after-{{VIEWPORT}}.png` in the same state.
- Remove any line that is only there because the agent couldn't interact.

`shotPairs()` doesn't change: the names stay `before-WxH.png` and `after-WxH.png`.

### Tests

- `agent.ts`: the args and MCP config builder. The browser tools are allowed, the three risky ones and `Read(//proc/**)` disallowed, `--sandbox` is on, output and the working folder are in the report folder, the server starts through `env -i` with only the five variables, and iPhone reports get WebKit with the iPhone device. `agentEnv` never sets `CLAUDE_CODE_OAUTH_TOKEN`, and sets the descriptor variable on plan runs.
- `model.ts`: `runClaude` hands an inherited descriptor to the child as fd 3 (a stub child that reads `/dev/fd/3`).
- `shot.ts`: `serve()` returns 404 for a symlink pointing out of the build folder and for a build folder that is itself a symlink out, and still serves a normal file.
- `fix.ts`: the local server serves the build folder and its URL reaches the prompt. A ticket without a viewport posts its 393x852 pair. On a plan run, a stdin that isn't a pipe stops it before Claude Code starts.
- `grants.ts`: a request carrying two base64 screenshots reserves about two image estimates, not their length.
- `workflows.test.ts`: both fix jobs install the MCP's browsers, the plan job installs `dnsmasq-base` and `ipset`, its agent step sends the token on stdin and its `--preserve-env` list doesn't name it, and those jobs still have no caches or new secrets.
- `agent-sandbox.sh`: its self-check runs on every plan job. Try it once in Docker on Ubuntu 24.04 before a real run, like the earlier sandbox work.
- The reconnect message: a test with Claude Code's real expired-token text, once there is one.

### Done means

`pnpm lint && pnpm typecheck && pnpm test` pass, the Worker is deployed, and in Docker with a dummy token no agent-user process has the token in its environment during a run. Then one real plan run on a ticket like 22cjje or dgd2fu shows: the self-check passes, the build fetches Google Fonts, the agent opens the popup or clicks to the last slide, and the before and after shots in Slack show that state. API-key runs go through the proxy, which a plan run doesn't touch, so their first real check waits until the agent key is in the Worker.

## Left to the builder

- First, in Docker: confirm Claude Code 2.1.321 starts MCP servers outside its shell sandbox. If it doesn't, stop and bring it back: the local server and Chromium's sandbox both rely on it. In the same session, check that 2.1.321 reads `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR` from a pipe (only 2.1.325 was checked; otherwise bump the pin), that no agent-user process shows the dummy token in its environment, and that the agent's Read on `/proc/self/environ` is refused.
- Whether ipset works with the runner's iptables (Ubuntu 24.04 uses iptables-nft). If it doesn't, move the agent user's rules into one nftables table and use dnsmasq's `nftset=`.
- The `@playwright/mcp` version to pin (released at least two weeks ago). Check its tool names and flags against the lists above.
- How dnsmasq starts, and its loopback address or port, as long as the self-check passes.
- How the MCP's browsers get installed (its bundled Playwright CLI, or `--executable-path`), as long as shot.ts's browsers keep working.
- The per-image token estimate, from Anthropic's vision docs for the proxy's models.
- Claude Code's exact message for an expired or revoked token (a revoked test token will show it).
- `planning/NEXT.md`: what to check on the first real run.
