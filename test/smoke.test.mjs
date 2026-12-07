import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const projectRoot = new URL("../", import.meta.url);
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const shell = process.platform === "win32";
const runAsync = promisify(execFile);
const testDsn = process.env.AUTOMAINTAINER_TEST_DSN;
const migrationNames = [{ name: "0001_workflows.sql" }, { name: "0002_schedules.sql" }, { name: "0003_configuration.sql" }, { name: "0004_harness.sql" }];

function runNpm(args, cwd, env = process.env) {
  const result = invokeNpm(args, cwd, env);
  assert.equal(
    result.status,
    0,
    `npm ${args.join(" ")} failed (signal: ${result.signal})\n${result.stdout}${result.stderr}`,
  );
  assert.equal(result.stderr, "");
  return result.stdout;
}

function invokeNpm(args, cwd, env) {
  const result = spawnSync(npm, args, { cwd, env, encoding: "utf8", shell });
  if (result.error) {
    throw result.error;
  }
  return result;
}

// Use a fresh database for each case. The test DSN must have CREATE DATABASE access.
async function withDatabase(run) {
  const { default: postgres } = await import("postgres");
  const admin = postgres(testDsn, { connect_timeout: 5 });
  const name = `maintenance_test_${randomUUID().replaceAll("-", "")}`;
  try {
    await admin`CREATE DATABASE ${admin(name)}`;
    try {
      await admin`ALTER DATABASE ${admin(name)} SET timezone TO 'UTC'`;
      const url = new URL(testDsn);
      url.pathname = `/${name}`;
      const sql = postgres(url.toString());
      try {
        await run(sql, { ...process.env, AUTOMAINTAINER_DSN: url.toString() });
      } finally {
        await sql.end();
      }
    } finally {
      await admin`DROP DATABASE ${admin(name)}`;
    }
  } finally {
    await admin.end();
  }
}

async function assertMigrated(sql) {
  const tables = await sql`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename LIKE 'maintenance_%'
    ORDER BY tablename
  `;
  assert.deepEqual(tables.map(({ tablename }) => tablename), [
    "maintenance_configuration",
    "maintenance_migrations",
    "maintenance_occurrences",
    "maintenance_repositories",
    "maintenance_runs",
    "maintenance_schedules",
    "maintenance_tasks",
  ]);
  const indexes = await sql`
    SELECT indexname FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'maintenance_schedules_due_idx'
  `;
  assert.deepEqual([...indexes], [{ indexname: "maintenance_schedules_due_idx" }]);
  const ledger = await sql`SELECT name FROM maintenance_migrations ORDER BY name`;
  assert.deepEqual([...ledger], migrationNames);
}

test("builds the TypeScript entry point from scratch", async (t) => {
  const project = mkdtempSync(join(tmpdir(), "autonomous-maintenance-smoke-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));

  for (const name of ["package.json", "package-lock.json", "tsconfig.json", "src", "client", "node_modules"]) {
    cpSync(new URL(name, projectRoot), join(project, name), {
      recursive: true,
      verbatimSymlinks: true,
    });
  }

  const entryPoint = join(project, "dist", "index.js");
  assert.ok(!existsSync(entryPoint), "the temporary project should start without dist/index.js");
  runNpm(["run", "build"], project);
  assert.ok(existsSync(entryPoint), "the build should generate dist/index.js");

  await t.test("requires a DSN for each command", () => {
    const env = { ...process.env };
    delete env.AUTOMAINTAINER_DSN;
    for (const command of ["migrate", "schedule-list"]) {
      const { status, stdout, stderr } = invokeNpm(["--silent", "start", "--", command], project, env);
      assert.equal(status, 2);
      assert.equal(stdout, "");
      assert.match(stderr, /: error: Set AUTOMAINTAINER_DSN to the PostgreSQL connection string\n$/);
    }
  });

  const skip = testDsn ? false : "set AUTOMAINTAINER_TEST_DSN to a disposable PostgreSQL server";
  const structuredPlan = {
    summary: "Make plan review clearer.",
    steps: [
      {
        change: "Render an ordered list of steps.",
        files: [{ path: "client/src/main.tsx", status: "existing" }],
        verification: "Open the plan and confirm the first change is numbered 1.",
      },
      {
        change: "Add a reusable plan fixture.",
        files: [{ path: "test/fixtures/plan.json", status: "new" }],
        verification: "Run npm test and confirm the fixture decodes successfully.",
      },
    ],
    assumptions: ["The approval process stays in place."],
    open_questions: ["Should the verification text include a link?"],
  };
  const malformed = "  Planner review\n\n1. Inspect the task.\n";
  const invalid = [
    { ...structuredPlan, summary: " " },
    ...[
      { change: "" },
      { verification: " " },
      { files: [{ path: "../outside.ts", status: "new" }] },
      { files: [{ path: "/absolute.ts", status: "new" }] },
      { files: [{ path: "missing.ts", status: "existing" }] },
      { files: [{ path: "client/src/main.tsx", status: "new" }] },
      { files: [{ path: "client/src", status: "existing" }] },
      { files: [{ path: "client/src/main.tsx", status: "modified" }] },
    ].map((patch) => ({ ...structuredPlan, steps: [{ ...structuredPlan.steps[0], ...patch }] })),
  ].map((plan) => JSON.stringify(plan, null, 2));
  const { decodePlan, planningPrompt } = await import(join(project, "dist/ai/planning.js"));

  await t.test("decodes a structured plan in order and preserves invalid responses verbatim", async () => {
    const json = JSON.stringify(structuredPlan);
    assert.deepEqual(await decodePlan(json, project), structuredPlan);
    assert.deepEqual(await decodePlan(`\`\`\`json\n${json}\n\`\`\`\n`, project), structuredPlan);
    for (const output of [malformed, ...invalid]) {
      assert.deepEqual(await decodePlan(output, project), { summary: output, steps: [] });
    }
  });

  const { runHarness } = await import(join(project, "dist/ai/harness.js"));
  const fakeBin = join(project, "fake-bin");
  mkdirSync(fakeBin);
  for (const [command, requiredFlags] of [
    ["codex", ["exec", "--sandbox=read-only", "--json"]],
    ["claude", ["--print", "--permission-mode", "dontAsk", "--tools", "Read,Glob,Grep"]],
  ]) {
    writeFileSync(join(fakeBin, command), `#!/usr/bin/env node
const args = process.argv.slice(2);
for (const flag of ${JSON.stringify(requiredFlags)}) if (!args.includes(flag)) process.exit(1);
if (args.some((arg) => arg.startsWith("--ask-for-approval"))) process.exit(1);
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => prompt += chunk);
process.stdin.on("end", () => {
  if (!prompt.includes('"open_questions"')) process.exit(1);
  if (process.env.TEST_PLAN_FAILURE === "1") {
    console.error("Planner fixture failed");
    process.exitCode = 17;
    return;
  }
  const output = process.env.TEST_PLAN_OUTPUT;
  const event = ${command === "codex"}
    ? { type: "item.completed", item: { type: "agent_message", text: output } }
    : { type: "result", result: output };
  console.log(JSON.stringify(event));
});
`, { mode: 0o755 });
  }

  async function withPlannerEnvironment(t, run) {
    const keys = ["PATH", "TEST_PLAN_OUTPUT", "TEST_PLAN_FAILURE"];
    const saved = keys.map((key) => process.env[key]);
    t.after(() => {
      for (const [index, key] of keys.entries()) {
        if (saved[index] === undefined) delete process.env[key];
        else process.env[key] = saved[index];
      }
    });
    process.env.PATH = `${fakeBin}${delimiter}${process.env.PATH}`;
    await run();
  }

  await t.test("uses the same plan format with both read-only harnesses", { skip: shell }, async (t) => {
    await withPlannerEnvironment(t, async () => {
      for (const harness of ["codex", "claude"]) {
        process.env.TEST_PLAN_OUTPUT = JSON.stringify(structuredPlan);
        const output = await runHarness(harness, project, planningPrompt("Improve plan review"), () => {});
        assert.deepEqual(await decodePlan(output, project), structuredPlan);
      }
    });
  });

  await t.test("saves live plans at the approval gate and reads a previously saved text plan", { skip: skip || shell }, async (t) => {
    await withPlannerEnvironment(t, async () => withDatabase(async (sql) => {
      const { acceptTask, createTask, listTasks } = await import(join(project, "dist/services/tasks.js"));
      const { loadRun } = await import(join(project, "dist/services/schedules.js"));
      const { migrate } = await import(join(project, "dist/database/postgres.js"));
      const { setConfiguration } = await import(join(project, "dist/config/settings.js"));
      await migrate(sql);
      for (const [harness, output, plan] of [
        ["codex", JSON.stringify(structuredPlan), structuredPlan],
        ["claude", malformed, { summary: malformed, steps: [] }],
        ["codex", invalid[0], { summary: invalid[0], steps: [] }],
      ]) {
        await setConfiguration(sql, [], harness);
        process.env.TEST_PLAN_OUTPUT = output;
        const id = await createTask(sql, "Improve plan review", project);
        await acceptTask(sql, id);
        const snapshot = await loadRun(sql, id);
        assert.equal(snapshot.run.state, "awaiting_implementation_approval");
        assert.deepEqual(snapshot.approvals, []);
        assert.equal(snapshot.worktree, null);
        assert.deepEqual(snapshot.plan, plan);
        assert.deepEqual(JSON.parse(snapshot.attempts[0].output_json), plan);
        assert.deepEqual((await listTasks(sql)).find((task) => task.run_id === id).plan, plan);
      }

      await setConfiguration(sql, [], "codex");
      const failedId = await createTask(sql, "A planner failure", project);
      const before = await loadRun(sql, failedId);
      process.env.TEST_PLAN_FAILURE = "1";
      const logs = [];
      await assert.rejects(acceptTask(sql, failedId, (line) => logs.push(line)), /exited with code 17/);
      assert.ok(logs.includes("Planner fixture failed"));
      assert.deepEqual(await loadRun(sql, failedId), before);

      const id = await createTask(sql, "Previously saved task", project);
      const legacy = { summary: "Legacy summary\n\n1. First change\n", steps: [] };
      await sql`
        UPDATE maintenance_runs
        SET snapshot = jsonb_set(
          jsonb_set(snapshot, '{plan}', ${sql.json(legacy)}),
          '{run,state}', '"awaiting_implementation_approval"'::jsonb
        )
        WHERE id = ${id}
      `;
      assert.deepEqual((await loadRun(sql, id)).plan, legacy);
      const task = (await listTasks(sql)).find((task) => task.run_id === id);
      assert.equal(task.state, "awaiting_implementation_approval");
      assert.deepEqual(task.plan, legacy);
    }));
  });

  await t.test("lists the weekly fixture exactly", { skip }, async () => {
    await withDatabase(async (sql, env) => {
      await sql`
        CREATE TABLE maintenance_schedules (
          id uuid PRIMARY KEY,
          configuration jsonb NOT NULL,
          next_due_at timestamptz NOT NULL,
          enabled boolean NOT NULL
        )
      `;
      const args = ["--silent", "start", "--", "schedule-list"];
      const id = "00000000-0000-4000-8000-000000000001";
      const due = "2030-01-01T00:00:00+00:00";
      const configuration = {
        id,
        name: "weekly",
        repository: { id: "00000000-0000-4000-8000-000000000002", local_path: project },
        objective: "Check fixtures",
        interval_seconds: 60,
        scenario: {
          simulation: { checks: [], diff: "Simulation fixture; no repository diff." },
          scanner: { findings: [] },
          planner: { summary: "No changes in the default simulation.", steps: [] },
          developer: { summary: "No changes in the default simulation.", changed_files: [] },
          tester: { summary: "No simulated checks supplied.", failures: [] },
          reviewer: { verdict: "acceptable", feedback: [] },
          security: { findings: [] },
        },
      };
      await sql`
        INSERT INTO maintenance_schedules VALUES (${id}, ${sql.json(configuration)}, ${due}, true)
      `;
      const earlierId = "00000000-0000-4000-8000-000000000003";
      const earlierDue = "2029-12-31T23:59:59.123456+00:00";
      const earlier = { ...configuration, id: earlierId, name: "paused" };
      await sql`
        INSERT INTO maintenance_schedules VALUES (${earlierId}, ${sql.json(earlier)}, ${earlierDue}::text::timestamptz, false)
      `;
      const before = await sql`SELECT * FROM maintenance_schedules ORDER BY id`;
      assert.equal(
        runNpm(args, project, env),
        `${earlierId}  disabled  ${earlierDue}  paused\n${id}  enabled  ${due}  weekly\n`,
      );
      const after = await sql`SELECT * FROM maintenance_schedules ORDER BY id`;
      assert.deepEqual([...after], [...before]);
      await sql`DELETE FROM maintenance_schedules`;
      assert.equal(runNpm(args, project, env), "");

      await sql`DROP TABLE maintenance_schedules`;
      const { status, stdout, stderr } = invokeNpm(args, project, env);
      assert.equal(status, 1);
      assert.equal(stdout, "");
      assert.equal(stderr, "PostgreSQL checkpoint operation failed (42P01)\n");
    });
  });

  await t.test("applies migrations and skips them on a second invocation", { skip }, async () => {
    await withDatabase(async (sql, env) => {
      const args = ["--silent", "start", "--", "migrate"];
      assert.equal(runNpm(args, project, env), "");
      await assertMigrated(sql);
      assert.equal(runNpm(args, project, env), "");
      await assertMigrated(sql);
    });
  });

  await t.test("serializes concurrent migration invocations", { skip }, async () => {
    await withDatabase(async (sql, env) => {
      const migrate = () => runAsync(npm, ["--silent", "start", "--", "migrate"], {
        cwd: project,
        env,
        shell,
      });
      const results = await Promise.allSettled([migrate(), migrate()]);
      for (const result of results) {
        assert.equal(result.status, "fulfilled", result.reason?.stderr);
        assert.equal(result.value.stdout, "");
        assert.equal(result.value.stderr, "");
      }
      await assertMigrated(sql);
    });
  });
});

