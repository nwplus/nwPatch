import type { Area, Target } from "@nwplus/hotfix-targets";
import type { Deps } from "./app.ts";

export type Design = { file: string | null; page: string | null; thread: string | null };

// What a lead saved from Slack wins over the target file, and TBD there means not set up yet.
export async function designOf(d: Deps, t: Target, area: Area): Promise<Design> {
  let saved: Partial<Design> = {};
  try {
    saved = JSON.parse((await d.store.getSetting(`design:${t.id}:${area.id}`)) ?? "{}");
  } catch {}
  const set = (v?: string | null) => (v && !v.endsWith("TBD") ? v : null);
  return {
    file: set(saved.file) ?? set(area.design?.figma?.file),
    page: set(saved.page) ?? set(area.design?.figma?.page),
    thread: set(saved.thread) ?? set(area.design?.frame_pack.slack_thread),
  };
}
