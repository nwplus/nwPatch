import type { Area, Target } from "@nwplus/hotfix-targets";
import { github } from "./lib.ts";

// Adapters are keyed by the target file's `preview`, `verify` and `runner` fields; v1 has one of each.
export const previews: Record<
  NonNullable<Area["preview"]>["adapter"],
  (repo: string, pr: number, site: string) => Promise<string | null>
> = {
  // FirebaseExtended/action-hosting-deploy comments the channel URL on the PR. Only its own
  // comments count, and only a URL on the area's Hosting site for this PR.
  "firebase-pr-comment": async (repo, pr, site) => {
    const comments = await github<{ body: string; user: { login: string } }[]>(
      `/repos/${repo}/issues/${pr}/comments?per_page=100`,
    );
    const exact = new RegExp(`^https://${site}--pr${pr}-[a-z0-9-]+\\.web\\.app/?$`);
    for (const c of comments.reverse()) {
      if (c.user.login !== "github-actions[bot]") continue;
      const url = (c.body.match(/https:\/\/[^\s)<>\]"']+/g) ?? []).find((u) => exact.test(u));
      if (url) return url.replace(/\/$/, "");
    }
    return null;
  },
};

export const RUNNERS: Target["runner"][] = ["actions-public"];

export function assertRunner(t: Target) {
  // Private targets need a private runner so their code never reaches public logs. Not built yet.
  if (!RUNNERS.includes(t.runner)) throw new Error(`runner ${t.runner} isn't implemented`);
}
