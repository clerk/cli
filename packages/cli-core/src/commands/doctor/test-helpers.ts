import type { ResolvedProfile } from "../../lib/config.ts";

/** `root`, linked to the test application's development instance. */
export const linked = (root: string): ResolvedProfile => ({
  path: root,
  resolvedVia: "directory",
  availableRemote: undefined,
  profile: { workspaceId: "", appId: "app_test", instances: { development: "ins_test" } },
});
