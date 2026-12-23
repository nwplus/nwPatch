const enc = new TextEncoder();

async function hmacHex(secret: string, data: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// https://api.slack.com/authentication/verifying-requests-from-slack
export async function verifySlack(
  secret: string,
  body: string,
  timestamp: string | undefined,
  signature: string | undefined,
  nowSeconds = Math.floor(Date.now() / 1000),
) {
  if (!secret || !timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > 300) return false;
  return safeEqual(`v0=${await hmacHex(secret, `v0:${timestamp}:${body}`)}`, signature);
}

export async function verifyGithub(secret: string, body: string, signature: string | undefined) {
  if (!secret || !signature) return false;
  return safeEqual(`sha256=${await hmacHex(secret, body)}`, signature);
}

export type SlackUser = {
  id: string;
  deleted?: boolean;
  is_bot?: boolean;
  is_restricted?: boolean;
  is_ultra_restricted?: boolean;
  is_stranger?: boolean;
};

export type Slack = {
  call<T = Record<string, unknown>>(method: string, args: Record<string, unknown>): Promise<T>;
};

// Slack says how long to wait when it's asked too much at once. Without the wait, a report that came in
// right then would be lost: Slack got its 200 already, so it won't send it again. The Worker has 30
// seconds after that 200.
const MAX_WAIT_S = 10;

export function slackClient(token: string, fetcher: typeof fetch = fetch): Slack {
  return {
    async call(method, args) {
      const body = new URLSearchParams();
      // Posts and updates don't unfurl unless the call asks: only a ticket's post does, so its hidden
      // source link shows the reporter's message as a preview card.
      const posts = method === "chat.postMessage" || method === "chat.update";
      const all = posts ? { unfurl_links: false, unfurl_media: false, ...args } : args;
      for (const [k, v] of Object.entries(all)) {
        if (v !== undefined) body.set(k, typeof v === "string" ? v : JSON.stringify(v));
      }
      const send = () =>
        fetcher(`https://slack.com/api/${method}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body,
        });
      let res = await send();
      for (let tries = 0; res.status === 429 && tries < 2; tries++) {
        const wait = Number(res.headers.get("retry-after")) || 1;
        await new Promise((r) => setTimeout(r, Math.min(wait, MAX_WAIT_S) * 1000));
        res = await send();
      }
      const json = (await res.json()) as { ok: boolean; error?: string };
      if (!json.ok) throw new Error(`slack ${method}: ${json.error}`);
      return json as never;
    },
  };
}

// Full workspace members only: no bots, guests or Slack Connect people.
export async function isMember(slack: Slack, user: string) {
  const { user: u } = await slack.call<{ user: SlackUser }>("users.info", { user });
  return !(u.deleted || u.is_bot || u.is_restricted || u.is_ultra_restricted || u.is_stranger);
}
