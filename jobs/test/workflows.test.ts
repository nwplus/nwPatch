import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const DIR = join(import.meta.dirname, "../../.github/workflows");

// A job that runs the agent or the target's code may reference no secrets: every secret a job
// references is loaded into its runner when the job starts, and a step with sudo can read it
// from memory. The one exception is the owner's plan token, in the subscription job only, from
// its environment, where the agent runs as a user without sudo.
const PLAN_TOKEN = "CLAUDE_CODE_OAUTH_TOKEN";
const PLAN_JOB = "fix-subscription";
// The environment comes only from prepare's verified output: the presser, as the Worker confirmed.
const PLAN_ENV = ["claude-plan-", "$", "{{ needs.prepare.outputs.plan_owner }}"].join("");
const allowedIn = (job: string, def: Record<string, unknown>) =>
  job === PLAN_JOB && def.environment === PLAN_ENV ? [PLAN_TOKEN] : [];

// The agent step, the gate (it runs the target's lint and tests), or Claude Code itself.
const RUNS_UNTRUSTED = [
  /fix\.ts\s+(agent|gate|install)\b/,
  /@anthropic-ai\/claude-code/,
  /\bclaude\s+-p\b/,
];

type Workflow = { on?: unknown; env?: unknown; jobs: Record<string, Record<string, unknown>> };

function secretsIn(value: unknown) {
  const text = JSON.stringify(value ?? {});
  const names = [...text.matchAll(/secrets\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)/g)].map(
    (m) => m[1] as string,
  );
  const wholesale = /secrets\s*\[|toJSON\(\s*secrets\s*\)|"secrets"\s*:\s*"inherit"/.test(text);
  return { names, wholesale };
}

function untrustedJobsWithSecrets(wf: Workflow) {
  const bad: { job: string; secrets: string[] }[] = [];
  const untrusted: string[] = [];
  for (const [name, job] of Object.entries(wf.jobs)) {
    if (!RUNS_UNTRUSTED.some((re) => re.test(JSON.stringify(job)))) continue;
    untrusted.push(name);
    // Workflow-level env reaches every job, so it counts here too.
    const found = [secretsIn(job), secretsIn(wf.env)];
    const names = found.flatMap((f) => f.names).filter((n) => !allowedIn(name, job).includes(n));
    if (names.length || found.some((f) => f.wholesale))
      bad.push({ job: name, secrets: names.length ? names : ["(all secrets)"] });
  }
  return { bad, untrusted };
}

// A GitHub expression, built up so the strings don't look like JS templates to the linter.
const expr = (x: string) => ["$", "{{ ", x, " }}"].join("");

const workflows = readdirSync(DIR)
  .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
  .map((f) => ({ file: f, wf: parse(readFileSync(join(DIR, f), "utf8")) as Workflow }));

describe("workflow secrets", () => {
  it("keeps every secret out of jobs that run the agent or target code", () => {
    const all = workflows.flatMap(({ file, wf }) => {
      const r = untrustedJobsWithSecrets(wf);
      return [{ file, ...r }];
    });
    // The check has to find the fix job, or it's checking nothing.
    expect(all.flatMap((x) => x.untrusted.map((j) => `${x.file}:${j}`))).toContain(
      "ticket.yml:fix",
    );
    expect(
      all.flatMap((x) => x.bad.map((b) => `${x.file}:${b.job} uses ${b.secrets.join(", ")}`)),
    ).toEqual([]);
  });

  it("keeps the plan token in the subscription job, through its environment, and nowhere else", () => {
    const holders = workflows.flatMap(({ file, wf }) =>
      Object.entries(wf.jobs)
        .filter(([, job]) => secretsIn(job).names.includes(PLAN_TOKEN))
        .map(([name, job]) => `${file}:${name}:${String(job.environment)}`),
    );
    expect(holders).toEqual([`ticket.yml:${PLAN_JOB}:${PLAN_ENV}`]);
    const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
    expect(untrustedJobsWithSecrets(ticket).untrusted).toEqual(["fix", PLAN_JOB]);
    // No per-plan concurrency group: the Worker's limit of 3 covers API and plan runs together.
    expect(ticket.jobs[PLAN_JOB]?.concurrency).toBeUndefined();
    // Nothing a caller controls (the dispatch payload, inputs) reaches the environment.
    const plan = JSON.stringify([ticket.jobs[PLAN_JOB]?.environment, ticket.jobs[PLAN_JOB]?.if]);
    expect(plan).not.toMatch(/client_payload|inputs\./);
    const fromPayload = structuredClone(ticket);
    (fromPayload.jobs[PLAN_JOB] as Record<string, unknown>).environment = [
      "claude-plan-",
      "$",
      "{{ github.event.client_payload.owner }}",
    ].join("");
    expect(untrustedJobsWithSecrets(fromPayload).bad).toEqual([
      { job: PLAN_JOB, secrets: [PLAN_TOKEN] },
    ]);
    // Without the environment, or in the API job, the same token counts as a leak.
    const noEnv = structuredClone(ticket);
    delete (noEnv.jobs[PLAN_JOB] as Record<string, unknown>).environment;
    expect(untrustedJobsWithSecrets(noEnv).bad).toEqual([{ job: PLAN_JOB, secrets: [PLAN_TOKEN] }]);
    const inFix = structuredClone(ticket);
    (inFix.jobs.fix as Record<string, unknown>).env = { T: expr(`secrets.${PLAN_TOKEN}`) };
    expect(untrustedJobsWithSecrets(inFix).bad).toEqual([{ job: "fix", secrets: [PLAN_TOKEN] }]);
    const another = structuredClone(ticket);
    (another.jobs[PLAN_JOB] as Record<string, unknown>).env = {
      S: expr("secrets.SLACK_BOT_TOKEN"),
    };
    expect(untrustedJobsWithSecrets(another).bad).toEqual([
      { job: PLAN_JOB, secrets: ["SLACK_BOT_TOKEN"] },
    ]);
  });

  it("catches a secret slipped into the fix job, its env, or the workflow's env", () => {
    const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
    const withStepSecret = structuredClone(ticket);
    (withStepSecret.jobs.fix?.steps as { env?: Record<string, string> }[])[0] = {
      env: { X: expr("secrets.SLACK_BOT_TOKEN") },
    };
    expect(untrustedJobsWithSecrets(withStepSecret).bad).toEqual([
      { job: "fix", secrets: ["SLACK_BOT_TOKEN"] },
    ]);
    const withTopEnv = {
      ...structuredClone(ticket),
      env: { KEY: expr("secrets.ANTHROPIC_API_KEY") },
    };
    expect(untrustedJobsWithSecrets(withTopEnv).bad.map((b) => b.job)).toContain("fix");
    const withAll = structuredClone(ticket);
    (withAll.jobs.fix as Record<string, unknown>).env = { ALL: expr("toJSON(secrets)") };
    expect(untrustedJobsWithSecrets(withAll).bad[0]?.secrets).toEqual(["(all secrets)"]);
  });

  it("keeps the triage key and the federation setup in the jobs that call Anthropic directly", () => {
    const direct = ["ticket.yml:triage"];
    const federation =
      /anthropic-triage|ANTHROPIC_(FEDERATION_RULE|ORGANIZATION|SERVICE_ACCOUNT|WORKSPACE)_ID|ANTHROPIC_IDENTITY_TOKEN/;
    const where = (has: (job: Record<string, unknown>) => boolean) =>
      workflows.flatMap(({ file, wf }) =>
        Object.entries(wf.jobs)
          .filter(([, job]) => has(job))
          .map(([name]) => `${file}:${name}`),
      );
    // Never fix or fix-subscription: the agent gets Anthropic only through the Worker's proxy.
    expect(where((job) => secretsIn(job).names.includes("ANTHROPIC_API_KEY"))).toEqual(direct);
    expect(where((job) => federation.test(JSON.stringify(job)))).toEqual(direct);
    // Workflow-level env would reach every job.
    for (const { file, wf } of workflows) {
      expect(secretsIn(wf.env).names, file).not.toContain("ANTHROPIC_API_KEY");
      expect(JSON.stringify(wf.env ?? {}), file).not.toMatch(federation);
    }
    // Its OIDC subject names the environment, the only one the federation rule accepts.
    const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
    expect(ticket.jobs.triage?.environment).toBe("anthropic-triage");
    expect(ticket.jobs.triage?.permissions).toMatchObject({ "id-token": "write" });
  });

  it("has no Push to the PR or Open the PR job, and answers no dispatch for them", () => {
    const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
    expect(Object.keys(ticket.jobs)).not.toContain("push-followup");
    expect(Object.keys(ticket.jobs)).not.toContain("open-pr");
    const text = readFileSync(join(DIR, "ticket.yml"), "utf8");
    expect(text).not.toMatch(/push_followup|open_pr/);
  });

  it("uses no dependency cache anywhere secrets or untrusted code run", () => {
    const caching = (wf: Workflow) =>
      Object.entries(wf.jobs).flatMap(([name, job]) => {
        const steps =
          (job.steps as { uses?: string; with?: Record<string, unknown> }[] | undefined) ?? [];
        return steps.some(
          (st) => st.uses?.startsWith("actions/cache") || (st.with && "cache" in st.with),
        )
          ? [name]
          : [];
      });
    for (const { file, wf } of workflows) {
      const risky =
        secretsIn(wf).names.length > 0 || untrustedJobsWithSecrets(wf).untrusted.length > 0;
      if (risky) expect(caching(wf), file).toEqual([]);
    }
    const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
    const poisoned = structuredClone(ticket);
    (poisoned.jobs.publish as { steps: { uses?: string }[] }).steps.push({
      uses: "actions/cache@v4",
    });
    expect(caching(poisoned)).toEqual(["publish"]);
  });

  it("never starts the API fix job for a private target", () => {
    const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
    expect(String(ticket.jobs.fix?.if)).toContain("needs.prepare.outputs.private != 'true'");
    const outputs = (ticket.jobs.prepare as { outputs: Record<string, string> }).outputs;
    expect(Object.keys(outputs)).toEqual(expect.arrayContaining(["private"]));
  });

  // prepare runs no target code, so it mints the private target's read token and leaves it with
  // the Worker. The fix job takes it once, clones, and revokes it.
  it("mints a read-only token for a private target in prepare and hands it over in env", () => {
    const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
    type Step = {
      name?: string;
      id?: string;
      if?: string;
      uses?: string;
      with?: Record<string, unknown>;
      env?: Record<string, string>;
      run?: string;
    };
    const steps = ticket.jobs.prepare?.steps as Step[];
    const read = steps.findIndex((s) => s.name === "Read token");
    const step = steps[read];
    const pin = ((ticket.jobs.publish?.steps ?? []) as Step[]).find((s) => s.id === "app")?.uses;
    expect(step?.uses).toBe(pin);
    expect(step?.id).toBe("read");
    expect(step?.if).toBe("steps.prepare.outputs.private == 'true'");
    expect(Object.keys(step?.with ?? {}).filter((k) => k.startsWith("permission-"))).toEqual([
      "permission-contents",
    ]);
    expect(step?.with).toMatchObject({
      "permission-contents": "read",
      "skip-token-revoke": true,
      repositories: expr("steps.prepare.outputs.repo_name"),
    });
    expect(read).toBeGreaterThan(steps.findIndex((s) => s.id === "prepare"));
    const handOff = steps[read + 1];
    expect(handOff?.run).toBe('node jobs/src/fix.ts read-token "$TICKET_ID"');
    expect(handOff?.env).toMatchObject({ READ_TOKEN: expr("steps.read.outputs.token") });
    // Never in a command line or a job output, both of which other people can see.
    expect(JSON.stringify([steps.map((s) => s.run), ticket.jobs.prepare?.outputs])).not.toContain(
      "steps.read",
    );
  });

  it("clones a private target in fetch, not with a checkout step", () => {
    const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
    const steps = ticket.jobs[PLAN_JOB]?.steps as {
      name?: string;
      if?: string;
      uses?: string;
      with?: Record<string, unknown>;
      run?: string;
    }[];
    const target = steps.find((s) => s.uses?.startsWith("actions/checkout") && s.with?.repository);
    const base = steps.find((s) => s.name === "Fetch the base for the diff");
    for (const s of [target, base]) expect(s?.if).toBe("needs.prepare.outputs.private != 'true'");
    expect(target?.with).not.toHaveProperty("token");
    expect(steps.find((s) => s.name === "Grant and inputs")?.run).toBe(
      'node jobs/src/fix.ts fetch "$TICKET_ID" "$REPORT" "$GITHUB_WORKSPACE/target"',
    );
  });

  // A private target needs the App's token to check out and fetch its base, kept in git's env. And
  // publish waits for a prepare that passed: its read-token steps run after it sets go.
  it("checks out a private target in publish with the App's token, only after prepare passed", () => {
    const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
    const job = ticket.jobs.publish as {
      if: string;
      steps: {
        name?: string;
        uses?: string;
        with?: Record<string, unknown>;
        env?: Record<string, string>;
        run?: string;
      }[];
    };
    expect(job.if).toBe(
      "always() && needs.prepare.result == 'success' && needs.prepare.outputs.go == 'true'",
    );
    const target = job.steps.find(
      (s) => s.uses?.startsWith("actions/checkout") && s.with?.repository,
    );
    expect(target?.with).toMatchObject({
      token: expr("steps.app.outputs.token || github.token"),
      "persist-credentials": false,
    });
    const base = job.steps.find((s) => s.name === "Fetch the base for the gate");
    expect(base?.env).toMatchObject({ GH_TOKEN: expr("steps.app.outputs.token") });
    expect(base?.run).toContain("GIT_CONFIG_KEY_0=http.https://github.com/.extraheader");
    expect(base?.run).not.toMatch(/^\s*git\b.*GH_TOKEN/m);
    // The PAT is gone: the App's token or nothing.
    expect(workflows.filter(({ wf }) => secretsIn(wf).names.includes("HOTFIX_PAT"))).toEqual([]);
  });

  it("never gives the fix jobs the App's key or the read token", () => {
    const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
    const holders = (wf: Workflow) =>
      ["fix", PLAN_JOB].filter((j) =>
        /HOTFIX_APP_PRIVATE_KEY|READ_TOKEN/.test(JSON.stringify(wf.jobs[j])),
      );
    expect(holders(ticket)).toEqual([]);
    const planted = structuredClone(ticket);
    (planted.jobs[PLAN_JOB]?.steps as { env?: object }[])[0] = {
      env: { READ_TOKEN: expr("steps.read.outputs.token") },
    };
    expect(holders(planted)).toEqual([PLAN_JOB]);
  });

  // GitHub keeps its own value for these whatever a workflow's env says (GITHUB_TOKEN is just a
  // name), so the plan job's agent user once looked for the grant in the runner's temp folder.
  it("sets none of GitHub's own RUNNER_ or GITHUB_ variables in an env", () => {
    const own = /^RUNNER_|^GITHUB_(?!TOKEN$)/;
    const set = workflows.flatMap(({ file, wf }) =>
      [
        wf.env,
        ...Object.values(wf.jobs).flatMap((job) => [
          job.env,
          ...((job.steps as { env?: unknown }[] | undefined) ?? []).map((s) => s.env),
        ]),
      ].flatMap((env) =>
        Object.keys((env as object | undefined) ?? {})
          .filter((k) => own.test(k))
          .map((k) => `${file}: ${k}`),
      ),
    );
    expect(set).toEqual([]);
  });

  it("installs the browser's own Chromium and WebKit wherever the agent runs", () => {
    const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
    for (const name of ["fix", PLAN_JOB])
      expect(JSON.stringify(ticket.jobs[name])).toMatch(
        /playwright-mcp install-browser chromium webkit/,
      );
  });

  it("installs dnsmasq and ipset for the plan job's egress allowlist", () => {
    const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
    expect(JSON.stringify(ticket.jobs[PLAN_JOB])).toMatch(
      /apt-get install[^"]*\bdnsmasq-base ipset\b/,
    );
  });

  // GitHub's image leaves /opt open to everyone, with the runner's node in it, so the agent's code could
  // leave a sudo there for the runner's next step.
  it("shuts the agent user out of the runner's tool folders before it runs anything", () => {
    const script = readFileSync(join(DIR, "../../scripts/agent-sandbox.sh"), "utf8");
    const shut = script.indexOf("sudo chmod -R o-w /opt /usr/share");
    expect(shut).toBeGreaterThan(-1);
    expect(shut).toBeLessThan(script.indexOf("as_user()"));
    const check = script.match(/^IFS=: read -ra folders[\s\S]*?^done$/m)?.[0] ?? "";
    // The check itself, with a test that says one folder is writable.
    const run = (open: string) =>
      spawnSync(
        "bash",
        [
          "-c",
          `fail() { echo "$1"; exit 1; }; as_user() { [ "$3" = "${open}" ]; }; PATH=/opt/tools/node/bin:/usr/bin\n${check}\necho fine`,
        ],
        { encoding: "utf8" },
      ).stdout.trim();
    expect(run("/nowhere")).toBe("fine");
    for (const open of ["/opt/tools/node/bin", "/opt/tools", "/opt"])
      expect(run(open)).toBe(`the agent user can write to ${open}, which is on the runner's PATH`);
    // Both jobs that run the target's code go through it first.
    for (const [file, job] of [
      ["ticket.yml", "fix-subscription"],
      ["canary.yml", "canary"],
    ] as const) {
      const wf = workflows.find((w) => w.file === file)?.wf as Workflow;
      const steps = (wf.jobs[job]?.steps ?? []) as { run?: string }[];
      const at = (re: RegExp) => steps.findIndex((s) => re.test(s.run ?? ""));
      expect(at(/agent-sandbox\.sh/), file).toBeGreaterThan(-1);
      expect(at(/agent-sandbox\.sh/), file).toBeLessThan(at(/fix\.ts install\b/));
    }
  });

  // Yama's scope 1 lets only an ancestor attach, so a dev server the stack started earlier can't
  // read the plan token out of the Agent step's memory.
  it("limits ptrace to ancestors in the plan job before any target code runs", () => {
    const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
    const steps = (ticket.jobs[PLAN_JOB]?.steps ?? []) as { name?: string; run?: string }[];
    const at = (re: RegExp) => steps.findIndex((s) => re.test(s.run ?? ""));
    const yama = at(/^sudo sysctl -w kernel\.yama\.ptrace_scope=1$/m);
    expect(steps[yama]?.name).toBe("Tools the agent user can reach");
    expect(yama).toBeLessThan(at(/fix\.ts (?:install|stack)\b/));
  });

  // Postgres runs as uid 70 on the host network, where its superuser's COPY ... TO PROGRAM would
  // otherwise reach past the agent's allowlist. DNS is refused too, since a name can carry data.
  it("holds Postgres's uid to loopback with no DNS, before Postgres starts", () => {
    const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
    const steps = (ticket.jobs[PLAN_JOB]?.steps ?? []) as { name?: string; run?: string }[];
    const at = (re: RegExp) => steps.findIndex((s) => re.test(s.run ?? ""));
    const rules = at(/--uid-owner 70 /);
    expect(steps[rules]?.name).toBe("The agent user and its egress allowlist");
    expect(rules).toBeLessThan(at(/fix\.ts db\b/));
    const block = steps[rules]?.run?.match(/^for t in iptables ip6tables; do$[\s\S]*?^done$/m)?.[0];
    const sudo = spawnSync("bash", ["-c", `sudo() { echo "$*"; }\n${block}`], { encoding: "utf8" });
    const pg = "-I OUTPUT -m owner --uid-owner 70";
    expect(sudo.stdout.trim().split("\n")).toEqual(
      ["iptables", "ip6tables"].flatMap((t) => [
        `${t} ${pg} -p udp --dport 53 -j REJECT`,
        `${t} ${pg} -p tcp --dport 53 -j REJECT`,
        `${t} ${pg} ! -o lo -j REJECT`,
      ]),
    );
  });

  it("gives the agent user its own temp folder through sudo", () => {
    const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
    // Commands sudo runs as the agent user, not ones aimed at it like pkill -u.
    const runs = ((ticket.jobs[PLAN_JOB]?.steps as { run?: string }[]) ?? [])
      .map((s) => s.run ?? "")
      .filter((r) => /\bsudo (?:-\S+ )*-u "\$AGENT_USER"/.test(r));
    expect(runs).toHaveLength(5);
    for (const r of runs) {
      expect(r).toContain("RUNNER_TEMP=/tmp/hotfix-agent-tmp node jobs/src/fix.ts");
      // Preserving it would hand over the runner's folder, where the grant is.
      expect(r.match(/--preserve-env=(\S+)/)?.[1]).not.toMatch(/RUNNER_TEMP/);
    }
  });

  // agentEnv sets CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, so Claude Code runs every shell command in its
  // sandbox, which needs both. Without them the agent can't run a single command.
  it("installs the sandbox tools for the agent's shell wherever the agent runs", () => {
    const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
    const agents = Object.entries(ticket.jobs).filter(([, job]) =>
      /fix\.ts\s+agent\b/.test(JSON.stringify(job)),
    );
    expect(agents.map(([name]) => name).sort()).toEqual(["fix", "fix-subscription"]);
    for (const [, job] of agents)
      expect(JSON.stringify(job)).toMatch(/apt-get install[^"]*\bbubblewrap socat\b/);
  });

  // Inside that sandbox the home folder is read-only, so the target's packages go in first, from a
  // step of their own: as the agent user on a plan run, and never next to the plan token.
  it("installs the target's packages before the agent, in a step without the plan token", () => {
    const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
    for (const name of ["fix", "fix-subscription"]) {
      const steps = (ticket.jobs[name]?.steps ?? []) as { run?: string; env?: object }[];
      const at = (re: RegExp) => steps.findIndex((s) => re.test(s.run ?? ""));
      const install = at(/fix\.ts install\b/);
      expect(install).toBeGreaterThan(-1);
      expect(install).toBeLessThan(at(/fix\.ts agent\b/));
      expect(JSON.stringify(steps[install])).not.toContain(PLAN_TOKEN);
      if (name === PLAN_JOB) expect(steps[install]?.run).toContain('-u "$AGENT_USER"');
    }
  });

  // checkout's post step runs git as the runner in target/, which would run a core.fsmonitor the
  // target's tests wrote into target/.git/config, next to the plan token in memory. One rename out
  // of the workspace, so nothing the agent user left running can race it.
  it("stops the agent user and moves the target out after the plan job's gate, whatever happened", () => {
    const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
    const steps = (ticket.jobs[PLAN_JOB]?.steps ?? []) as { run?: string; if?: string }[];
    const at = (re: RegExp) => steps.findIndex((s) => re.test(s.run ?? ""));
    const gone = at(/^\[ ! -e target \] \|\| sudo mv target "\$RUNNER_TEMP\/target-done"$/m);
    expect(steps[gone]?.run).toContain('sudo pkill -KILL -u "$AGENT_USER" || true');
    expect(gone).toBeGreaterThan(at(/fix\.ts gate\b/));
    expect(gone).toBeLessThan(at(/fix\.ts send\b/));
    expect(steps[gone]?.if).toBe("always()");
  });

  // Only the runner can use Docker, so Postgres and the e2e image start from runner steps, and the
  // stack and the baseline copies run as the agent user. Platform code runs in all of them but db,
  // so they print fixed lines, and nothing in the job may print the report folder or trace itself.
  it("runs a stack target's Postgres, dev servers and e2e baselines without printing the platform", () => {
    type Step = { if?: string; uses?: string; with?: Record<string, unknown>; run?: string };
    const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
    const job = ticket.jobs[PLAN_JOB] as { "timeout-minutes": number; steps: Step[] };
    expect(job["timeout-minutes"]).toBe(90);
    const at = (cmd: string) =>
      job.steps.findIndex((s) => new RegExp(`fix\\.ts ${cmd}\\b`).test(s.run ?? ""));
    const asAgent = /^sudo -n -H -u "\$AGENT_USER" /;
    for (const cmd of ["stack", "baselines"]) expect(job.steps[at(cmd)]?.run).toMatch(asAgent);
    for (const cmd of ["db", "e2e"]) expect(job.steps[at(cmd)]?.run).toMatch(/^node jobs\/src/);
    // The dev servers, and anything else the agent left running, go before the e2e image runs.
    const stop = job.steps.findIndex((s) => /pkill -KILL -u "\$AGENT_USER"/.test(s.run ?? ""));
    expect(job.steps[stop]?.if).toBe("always()");
    const order = [at("db"), at("install"), at("stack"), at("agent"), at("gate"), stop, at("e2e")];
    expect(order[0]).toBeGreaterThan(job.steps.findIndex((s) => /agent-sandbox/.test(s.run ?? "")));
    expect([...order, at("baselines"), at("send")]).toEqual(
      [...order, at("baselines"), at("send")].sort((a, b) => a - b),
    );
    const just = job.steps.find((s) => s.uses?.startsWith("extractions/setup-just@"));
    expect(just?.uses).toMatch(/^extractions\/setup-just@[0-9a-f]{40}$/);
    expect(String(just?.with?.["just-version"])).toMatch(/^\d+\.\d+\.\d+$/);
    // Actions artifacts on a public repo are public.
    const uses = Object.values(ticket.jobs).flatMap((j) => (j.steps as Step[]).map((s) => s.uses));
    expect(uses.filter((u) => u?.startsWith("actions/upload-artifact"))).toEqual([]);
    for (const s of job.steps) {
      expect(s.run ?? "").not.toMatch(/\btee\b/);
      expect(s.run ?? "").not.toMatch(/\b(?:cat|head|tail)\b[^\n]*\$\{?REPORT\b/);
      expect(s.run ?? "").not.toMatch(/\bset\s+(?:-\w*x|-o\s+xtrace)/);
    }
  });

  // Deleting a branch takes write access to the target's code, which the watcher never holds.
  it("deletes the bot's branches from a job of their own, never from the watcher", () => {
    const watch = workflows.find((w) => w.file === "watch.yml")?.wf as Workflow;
    const appToken = (job: string) =>
      ((watch.jobs[job]?.steps as { uses?: string; with?: object }[] | undefined) ?? []).find((s) =>
        s.uses?.startsWith("actions/create-github-app-token"),
      )?.with;
    // Read only, for the compare API on a private repo.
    expect(appToken("watch")).toMatchObject({ "permission-contents": "read" });
    expect(appToken("cleanup")).toMatchObject({ "permission-contents": "write" });
    expect(watch.jobs.cleanup?.needs).toBe("watch");
    const cleanup = JSON.stringify(watch.jobs.cleanup);
    expect(cleanup).toContain("node jobs/src/cleanup.ts");
    expect(cleanup).not.toMatch(/watch\.ts|playwright|BROWSERS|SLACK_BOT_TOKEN/);
  });

  // The watcher reads GitHub and posts to Slack: no previews or deployed screenshots to take.
  it("installs no browser for the watcher", () => {
    const watch = workflows.find((w) => w.file === "watch.yml")?.wf as Workflow;
    expect(JSON.stringify(watch.jobs.watch)).not.toMatch(/playwright|BROWSERS|apparmor/);
  });

  it("hands the agent no build config from a repo variable", () => {
    const text = readFileSync(join(DIR, "ticket.yml"), "utf8");
    expect(text).not.toMatch(/build_env|HOTFIX_BUILD_ENV/);
  });

  // The jobs App is on the platform only, and asking for a repo it isn't on fails the token step.
  it("leaves frozen targets out of the App token steps' repos, like the watcher and cleanup do", () => {
    const steps = workflows.flatMap(({ file, wf }) =>
      Object.entries(wf.jobs).flatMap(([job, def]) =>
        ((def.steps as { id?: string; run?: string }[] | undefined) ?? [])
          .filter((s) => s.id === "repos")
          .map((s) => ({ at: `${file}:${job}`, run: s.run ?? "" })),
      ),
    );
    expect(steps.map((s) => s.at)).toEqual(["watch.yml:watch", "watch.yml:cleanup"]);
    expect(new Set(steps.map((s) => s.run)).size).toBe(1);
    // The step imports the loader from ./targets/src/load.ts, so run it where that is a short list.
    const root = mkdtempSync(join(tmpdir(), "repos-"));
    mkdirSync(join(root, "targets/src"), { recursive: true });
    const list = [
      { repo: "nwplus/old-site", phase: "frozen" },
      { repo: "nwplus/live-site", phase: "promote" },
    ];
    writeFileSync(
      join(root, "targets/src/load.ts"),
      `export const loadTargets = () => ${JSON.stringify(list)};\n`,
    );
    const out = join(root, "output");
    const r = spawnSync("bash", ["-c", steps[0]?.run ?? ""], {
      cwd: root,
      env: { ...process.env, GITHUB_OUTPUT: out },
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(out, "utf8")).toBe("names=live-site\n");
  });

  it("never triggers on pull_request_target, and the job workflows only on dispatch or schedule", () => {
    for (const { file, wf } of workflows) {
      const on = Object.keys(typeof wf.on === "string" ? { [wf.on]: null } : (wf.on as object));
      expect(on, file).not.toContain("pull_request_target");
      if (file !== "ci.yml") {
        expect(
          on.every((e) => ["repository_dispatch", "workflow_dispatch", "schedule"].includes(e)),
          file,
        ).toBe(true);
      }
    }
  });

  it("sends the plan token to the agent on a pipe, never through sudo's env", () => {
    const ticket = workflows.find((w) => w.file === "ticket.yml")?.wf as Workflow;
    const steps = (ticket.jobs[PLAN_JOB]?.steps ?? []) as { run?: string }[];
    const agent = steps.find((s) => /fix\.ts agent\b/.test(s.run ?? ""));
    expect(agent?.run).toMatch(
      /^printf '%s' "\$CLAUDE_CODE_OAUTH_TOKEN" \| sudo -n -H -u "\$AGENT_USER" /,
    );
    for (const s of steps) {
      expect(s.run?.match(/--preserve-env=(\S+)/)?.[1] ?? "").not.toContain(PLAN_TOKEN);
      // -E or a bare --preserve-env would hand the agent user the step's whole env, token included.
      expect(s.run ?? "").not.toMatch(/\bsudo\b[^\n]*\s(?:-[A-Za-z]*E\b|--preserve-env(?!=))/);
    }
  });
});
