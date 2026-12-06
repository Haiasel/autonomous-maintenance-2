import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const projectRoot = new URL("../", import.meta.url);

function runNpm(args, cwd) {
  const result = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", args, {
    cwd,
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
  return result.stdout;
}

test("builds the TypeScript entry point and starts the app", (t) => {
  const project = mkdtempSync(join(tmpdir(), "autonomous-maintenance-smoke-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));

  for (const name of ["package.json", "tsconfig.json", "src", "node_modules"]) {
    cpSync(new URL(name, projectRoot), join(project, name), {
      recursive: true,
      verbatimSymlinks: true,
    });
  }

  const entryPoint = join(project, "dist", "index.js");
  assert.ok(!existsSync(entryPoint), "the temporary project should start without dist/index.js");
  runNpm(["run", "build"], project);
  assert.ok(existsSync(entryPoint), "the build should generate dist/index.js");
  runNpm(["start"], project);
});
