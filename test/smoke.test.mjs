import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const projectRoot = new URL("../", import.meta.url);
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const shell = process.platform === "win32";
const runAsync = promisify(execFile);
const testDsn = process.env.AUTOMAINTAINER_TEST_DSN;
const migrationNames = [{ name: "0001_workflows.sql" }, { name: "0002_schedules.sql" }];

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

  for (const name of ["package.json", "package-lock.json", "tsconfig.json", "src", "node_modules"]) {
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

test("matches the pinned Python CLI against disposable databases", {
  skip: !testDsn || !process.env.AUTOMAINTAINER_REFERENCE_PYTHON,
}, async (t) => {
  const project = mkdtempSync(join(tmpdir(), "autonomous-maintenance-parity-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  for (const name of ["package.json", "package-lock.json", "tsconfig.json", "src", "node_modules"]) {
    cpSync(new URL(name, projectRoot), join(project, name), {
      recursive: true, verbatimSymlinks: true,
    });
  }
  runNpm(["run", "build"], project);
  const entryPoint = join(project, "dist", "index.js");
  const repository = join(project, "fixture");
  const { mkdirSync, readdirSync, realpathSync, writeFileSync } = await import("node:fs");
  mkdirSync(repository);
  const scenario = join(project, "scenario.json");
  writeFileSync(scenario, JSON.stringify({
    planner: { summary: "Review `fixtures` café", steps: [] },
  }));

  const python = process.env.AUTOMAINTAINER_REFERENCE_PYTHON;
  const invoke = (implementation, args, env) => {
    const [executable, prefix] = implementation === "python"
      ? [python, ["-m", "autonomous_maintenance"]]
      : [process.execPath, [entryPoint]];
    const { error, status, stdout, stderr } = spawnSync(executable, [...prefix, ...args], {
      cwd: repository, env, encoding: "utf8",
    });
    if (error) throw error;
    return { status, stdout, stderr };
  };
  const commands = ["migrate", "schedule-add", "schedule-list", "schedule-enable", "schedule-disable", "run-due", "report"];
  const missing = "00000000-0000-4000-8000-000000000033";
  const addArgs = ["schedule-add", "weekly", ".", "--objective", "Check fixtures", "--interval-seconds", "60"];
  const withoutDsn = { ...process.env };
  delete withoutDsn.AUTOMAINTAINER_DSN;
  for (const args of [
    ["--help"], [], ["unknown"], ["report", "bad"],
    ...commands.map((command) => [command, "--help"]),
    ...commands.map((command) => {
      if (command === "schedule-add") return addArgs;
      if (["schedule-enable", "schedule-disable", "report"].includes(command)) return [command, missing];
      return [command];
    }),
  ]) {
    assert.deepEqual(invoke("node", args, withoutDsn), invoke("python", args, withoutDsn), args.join(" "));
  }
  const unreachable = { ...process.env, AUTOMAINTAINER_DSN: "postgres://localhost:1/postgres" };
  assert.deepEqual(invoke("node", ["migrate"], unreachable), invoke("python", ["migrate"], unreachable));

  async function makeObservations(implementation) {
    const observations = [];
    await withDatabase(async (sql, env) => {
      const cli = (...args) => invoke(implementation, args, env);
      const observe = (...args) => observations.push(cli(...args));
      const generatedId = (result) => {
        assert.equal(result.status, 0, JSON.stringify(result));
        assert.equal(result.stderr, "");
        const id = result.stdout.trim().split("  ")[0];
        assert.match(id, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
        assert.equal(result.stdout.at(-1), "\n");
        return id;
      };

      observe("schedule-list");
      observe("migrate");
      await assertMigrated(sql);
      observe("migrate");
      await assertMigrated(sql);
      observe("schedule-list");
      observe(...addArgs, "--scenario", "missing.json");
      observe(...addArgs.slice(0, -1), "0");
      observe(...addArgs, "--first-due", "2030-01-01T00:00:00");
      observe("schedule-enable", missing);
      observe("schedule-disable", missing);
      observe("run-due", "--limit", "0");
      observe("report", missing);

      const due = "2001-01-01T00:00:00.123456+00:00";
      const schedule = generatedId(cli(...addArgs, "--first-due", due, "--scenario", scenario));
      const [registered] = await sql`
        SELECT configuration, next_due_at::text AS next_due_at, enabled FROM maintenance_schedules
      `;
      assert.equal(registered.configuration.id, schedule);
      assert.equal(registered.configuration.repository.local_path, realpathSync(repository));
      delete registered.configuration.id;
      delete registered.configuration.repository.id;
      observations.push(registered);

      for (const command of ["schedule-disable", "schedule-enable"]) {
        observe(command, schedule);
        const result = cli("schedule-list");
        observations.push({ ...result, stdout: result.stdout.replace(schedule, "schedule UUID") });
        const [record] = await sql`SELECT enabled FROM maintenance_schedules WHERE id = ${schedule}`;
        assert.equal(record.enabled, command === "schedule-enable");
      }
      const result = cli("run-due", "--limit", "1");
      const run = generatedId(result);
      observations.push({ ...result, stdout: result.stdout.replace(run, "run UUID") });
      const [occurrence] = await sql`
        SELECT occurrence.schedule_id, occurrence.due_at::text AS due_at,
               run.revision, run.snapshot,
               schedule.next_due_at > now() AS advanced,
               EXTRACT(EPOCH FROM (schedule.next_due_at - occurrence.due_at)) % 60 = 0 AS cadence
        FROM maintenance_occurrences AS occurrence
        JOIN maintenance_runs AS run ON run.id = occurrence.run_id
        JOIN maintenance_schedules AS schedule ON schedule.id = occurrence.schedule_id
        WHERE run.id = ${run}
      `;
      assert.equal(occurrence.schedule_id, schedule);
      assert.ok(occurrence.advanced && occurrence.cadence);
      assert.equal(occurrence.snapshot.run.id, run);
      observations.push({
        due: occurrence.due_at,
        revision: occurrence.revision,
        state: occurrence.snapshot.run.state,
        plan: occurrence.snapshot.plan,
        transitions: occurrence.snapshot.transitions.map(({ previous, current }) => [previous, current]),
        attempts: occurrence.snapshot.attempts.map(({ execution, events, output_json }) => [
          execution.role, execution.status, events, JSON.parse(output_json),
        ]),
      });
      const report = cli("report", run);
      observations.push({
        ...report,
        stdout: report.stdout.replace(run, "run UUID").replace(/^- Created .+$/m, "- Created timestamp"),
      });
      const pending = {
        ...occurrence.snapshot,
        run: { ...occurrence.snapshot.run, state: "pending" },
        transitions: [], attempts: [], plan: null,
      };
      await sql`
        UPDATE maintenance_runs SET revision = 0, snapshot = ${sql.json(pending)} WHERE id = ${run}
      `;
      const recovered = cli("run-due", "--limit", "1");
      assert.equal(generatedId(recovered), run);
      observations.push({ ...recovered, stdout: recovered.stdout.replace(run, "run UUID") });
      const [counts] = await sql`
        SELECT (SELECT count(*) FROM maintenance_runs) AS runs,
               (SELECT count(*) FROM maintenance_occurrences) AS occurrences
      `;
      assert.deepEqual(counts, { runs: "1", occurrences: "1" });
      observe("run-due");

      const defaultSchedule = generatedId(cli(
        ...addArgs, "--first-due", "2099-01-01T04:30:00+04:30",
      ));
      const [defaults] = await sql`
        SELECT configuration->'scenario' AS scenario, next_due_at::text AS next_due_at
        FROM maintenance_schedules WHERE id = ${defaultSchedule}
      `;
      observations.push(defaults);
      assert.deepEqual(readdirSync(repository), []);
    });
    return observations;
  }

  assert.deepEqual(await makeObservations("node"), await makeObservations("python"));
});
