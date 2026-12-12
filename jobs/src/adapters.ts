import type { Target } from "@nwplus/hotfix-targets";

// Adapters are keyed by the target file's `runner` field; v1 has one.
export const RUNNERS: Target["runner"][] = ["actions-public"];

export function assertRunner(t: Target) {
  // Private targets need a private runner so their code never reaches public logs. Not built yet.
  if (!RUNNERS.includes(t.runner)) throw new Error(`runner ${t.runner} isn't implemented`);
}
