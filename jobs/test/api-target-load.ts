import * as real from "@nwplus/hotfix-targets/load";
import { withApi } from "./fixtures.ts";

const mod = withApi(real);
export const { getTarget, loadTargets, TARGETS_DIR } = mod;
