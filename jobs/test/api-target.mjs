import { register } from "node:module";

// For child processes: --import this, and the load module also knows apiTarget.
register("./api-target-hooks.mjs", import.meta.url);
