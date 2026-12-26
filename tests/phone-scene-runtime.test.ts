import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { electronBinary } from "./helpers/electronBundle";

/**
 * The ask: the scene generator gives the checked-in files, or the gate names
 * a runtime it does not support. Under Electron's Node the check called a
 * current trace file out of step and said to regenerate it.
 */
it("refuses Electron's Node by name instead of calling a current file out of step", () => {
  const run = spawnSync(electronBinary(), ["scripts/generate-phone-scene.ts", "--check"], {
    cwd: resolve(__dirname, ".."),
    encoding: "utf8",
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("scripts/generate-phone-scene.ts: unsupported runtime: Electron");
  expect(run.stderr).toContain("run this script with plain Node");
  expect(run.stderr).not.toContain("out of step");
});
