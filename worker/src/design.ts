import type { Area, Target } from "@nwplus/hotfix-targets";
import { firstSet } from "@nwplus/hotfix-targets/shared";
import type { Deps } from "./app.ts";

export type Design = { file: string | null; page: string | null; thread: string | null };

// What a lead saved from Slack wins over the target file, and TBD there means not set up yet.
export async function designOf(d: Deps, t: Target, area: Area): Promise<Design> {
  let saved: Partial<Design> = {};
  try {
    saved = JSON.parse((await d.store.getSetting(`design:${t.id}:${area.id}`)) ?? "{}") ?? {};
  } catch {}
  return {
    file: firstSet(saved.file, area.design?.figma?.file),
    page: firstSet(saved.page, area.design?.figma?.page),
    thread: firstSet(saved.thread, area.design?.frame_pack.slack_thread),
  };
}
