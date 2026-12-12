import { execFileSync } from "node:child_process";

// The token goes through env, never argv: another user can read argv in ps, but not env.
export function gitAuthEnv(token: string): Record<string, string> {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    GIT_TERMINAL_PROMPT: "0",
  };
}

// A private target's checkout, before any agent code runs. Deeper than the public path's 50,
// since gate.ts's mergeBase can't deepen once the token is revoked.
export function clonePrivate(o: {
  remote: string;
  ref: string;
  base: string;
  branch?: string;
  dir: string;
  token: string;
}) {
  const env = { ...process.env, ...gitAuthEnv(o.token) };
  const git = (...args: string[]) => execFileSync("git", args, { env, stdio: "pipe" });
  const refs = [o.ref, o.base, ...(o.branch ? [o.branch] : [])].map(
    (r) => `+refs/heads/${r}:refs/remotes/origin/${r}`,
  );
  try {
    git("init", "-q", o.dir);
    git("-C", o.dir, "remote", "add", "origin", o.remote);
    git("-C", o.dir, "fetch", "--quiet", "--no-tags", "--depth=200", "origin", ...refs);
    git("-C", o.dir, "-c", "advice.detachedHead=false", "checkout", "-q", `origin/${o.ref}`);
  } catch {
    // git's own text names the repo and its refs, and this log is public.
    throw new Error("the private checkout failed");
  }
}

// Gone once the clone's done. A failed revoke is fine: the token expires within the hour.
export async function revokeToken(token: string) {
  await fetch("https://api.github.com/installation/token", {
    method: "DELETE",
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "user-agent": "nwplus-hotfix-bot",
      "x-github-api-version": "2022-11-28",
    },
  }).catch(() => null);
}
