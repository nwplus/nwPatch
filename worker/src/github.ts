import type { Store } from "./store.ts";

export type GithubEnv = {
  BOT_REPO: string;
  GITHUB_DISPATCH_TOKEN?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
};

export type Dispatch = (
  type: "triage" | "fix" | "followup" | "watch" | "redo",
  payload: Record<string, unknown>,
) => Promise<void>;

// An installation token as prepare and the canary hand it over. They're JWTs now (about 520
// characters, with dots and dashes).
export const INSTALLATION_TOKEN = /^ghs_[A-Za-z0-9_.-]{20,4096}$/;

const b64url = (data: Uint8Array | string) =>
  btoa(typeof data === "string" ? data : String.fromCharCode(...data))
    .replace(/=+$/, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");

// The App key must be PKCS#8 (docs/setup.md has the openssl line), since WebCrypto can't read PKCS#1.
async function appJwt(appId: string, pem: string) {
  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----|\s/g, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const iat = Math.floor(Date.now() / 1000) - 60;
  const head = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({ iat, exp: iat + 540, iss: appId }))}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(head));
  return `${head}.${b64url(new Uint8Array(sig))}`;
}

const gh = (fetcher: typeof fetch, token: string, path: string, init: RequestInit = {}) =>
  fetcher(`https://api.github.com${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "user-agent": "nwPatch",
      "x-github-api-version": "2022-11-28",
    },
  });

async function token(env: GithubEnv, store: Store, fetcher: typeof fetch) {
  if (env.GITHUB_DISPATCH_TOKEN) return env.GITHUB_DISPATCH_TOKEN;
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) throw new Error("no GitHub credentials");
  const cached = JSON.parse((await store.getSetting("gh_token")) ?? "null") as {
    token: string;
    expires_at: string;
  } | null;
  if (cached && Date.parse(cached.expires_at) - Date.now() > 5 * 60_000) return cached.token;

  const jwt = await appJwt(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY);
  const inst = (await (await gh(fetcher, jwt, `/repos/${env.BOT_REPO}/installation`)).json()) as {
    id: number;
  };
  const res = await gh(fetcher, jwt, `/app/installations/${inst.id}/access_tokens`, {
    method: "POST",
  });
  if (!res.ok) throw new Error(`installation token: ${res.status}`);
  const fresh = (await res.json()) as { token: string; expires_at: string };
  await store.setSetting("gh_token", JSON.stringify(fresh));
  return fresh.token;
}

// Payloads carry ids only; the job fetches everything else with its own secrets.
export function dispatcher(env: GithubEnv, store: Store, fetcher: typeof fetch = fetch): Dispatch {
  return async (type, payload) => {
    const res = await gh(
      fetcher,
      await token(env, store, fetcher),
      `/repos/${env.BOT_REPO}/dispatches`,
      {
        method: "POST",
        body: JSON.stringify({ event_type: type, client_payload: payload }),
      },
    );
    if (!res.ok) throw new Error(`dispatch ${type}: ${res.status}`);
  };
}

// Carries the HTTP status, so a missing permission (401, 403) can be told apart from an outage.
export class GithubError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type EnvironmentState = "missing" | "open" | "main-only";

export type GithubReads = {
  environment(name: string): Promise<EnvironmentState>;
  secretUpdatedAt(secret: string, environment?: string): Promise<string | null>;
};

// Reads only: the Worker never writes secrets, variables or environments.
export function githubReads(
  env: GithubEnv,
  store: Store,
  fetcher: typeof fetch = fetch,
): GithubReads {
  const get = async (path: string) => {
    const res = await gh(
      fetcher,
      await token(env, store, fetcher),
      `/repos/${env.BOT_REPO}${path}`,
    );
    if (res.status === 404) return null;
    if (!res.ok) throw new GithubError(res.status, `github ${path}: ${res.status}`);
    return res.json();
  };
  return {
    async environment(name) {
      const e = (await get(`/environments/${name}`)) as {
        deployment_branch_policy: { custom_branch_policies: boolean } | null;
      } | null;
      if (!e) return "missing";
      if (!e.deployment_branch_policy?.custom_branch_policies) return "open";
      const list = (await get(`/environments/${name}/deployment-branch-policies`)) as {
        branch_policies: { name: string; type?: string }[];
      } | null;
      const only = list?.branch_policies ?? [];
      return only.length === 1 && only[0]?.name === "main" && only[0].type === "branch"
        ? "main-only"
        : "open";
    },
    async secretUpdatedAt(secret, environment) {
      const path = environment
        ? `/environments/${environment}/secrets/${secret}`
        : `/actions/secrets/${secret}`;
      const s = (await get(path)) as { updated_at: string } | null;
      return s?.updated_at ?? null;
    },
  };
}
