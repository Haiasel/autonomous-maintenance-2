import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import test from "node:test";

const projectRoot = new URL("../", import.meta.url);
const entryPoint = new URL("dist/index.js", projectRoot);

function runNpm(args) {
  const result = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", args, {
    cwd: projectRoot,
    encoding: "utf8",
    shell: process.platform === "win32",
  });

  if (result.error) {
    throw result.error;
  }

  assert.equal(
    result.status,
    0,
    `npm ${args.join(" ")} failed (signal: ${result.signal})\n${result.stdout}${result.stderr}`,
  );
}

test("builds the TypeScript entry point and starts the app", () => {
  runNpm(["run", "build"]);
  assert.ok(existsSync(entryPoint), "the build should generate dist/index.js");
  runNpm(["start"]);
});
