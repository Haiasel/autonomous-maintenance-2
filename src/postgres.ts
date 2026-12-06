import { randomUUID } from "node:crypto";
import postgres from "postgres";

import type { MaintenanceSchedule, Scenario, WorkflowSnapshot, WorkflowState } from "./domain.js";
import { migrations } from "./migrations.js";
import { scenarioFromJson } from "./scenario.js";

type Sql = ReturnType<typeof postgres>;

type ScheduleRow = Pick<MaintenanceSchedule, "next_due_at" | "enabled"> & {
  configuration: Omit<MaintenanceSchedule, "next_due_at" | "enabled">;
};

export async function withPostgres<T>(
  dsn: string,
  operation: (sql: ReturnType<typeof postgres>) => Promise<T>,
): Promise<T> {
  let sql: ReturnType<typeof postgres> | undefined;
  try {
    sql = postgres(dsn, {
      max: 1,
      connect_timeout: 5,
      connection: { statement_timeout: 5000, lock_timeout: 4000 },
      onnotice: () => {},
    });
    return await operation(sql);
  } catch (error) {
    if (error instanceof RecordNotFound) throw error;
    const status = error instanceof Error && error.name === "PostgresError" && "code" in error
      ? ` (${error.code})`
      : "";
    throw new Error(`PostgreSQL checkpoint operation failed${status}`);
  } finally {
    await sql?.end({ timeout: 5 });
  }
}

export async function migrate(sql: ReturnType<typeof postgres>): Promise<void> {
  await sql.begin("isolation level read committed", async (transaction) => {
    await transaction`SELECT pg_advisory_xact_lock(1362611085)`;
    await transaction`
      CREATE TABLE IF NOT EXISTS maintenance_migrations (name text PRIMARY KEY)
    `;

    const rows = await transaction<{ name: string }[]>`SELECT name FROM maintenance_migrations`;
    const applied = new Set(rows.map(({ name }) => name));
    for (const migration of migrations) {
      if (!applied.has(migration.name)) {
        await transaction.unsafe(migration.sql);
        await transaction`INSERT INTO maintenance_migrations (name) VALUES (${migration.name})`;
      }
    }
  });
}

export async function listSchedules(
  sql: ReturnType<typeof postgres>,
): Promise<MaintenanceSchedule[]> {
  const rows = await sql<ScheduleRow[]>`
    SELECT configuration, enabled,
           to_char(next_due_at, 'YYYY-MM-DD"T"HH24:MI:SS.USTZH:TZM') AS next_due_at
    FROM maintenance_schedules AS schedule
    ORDER BY schedule.next_due_at, schedule.id
  `;

  return rows.map(({ configuration, next_due_at, enabled }) => ({
    ...configuration,
    // Keep PostgreSQL's microseconds and omit the fraction when it is zero.
    next_due_at: next_due_at.replace(".000000", ""),
    enabled,
  }));
}

export class RecordNotFound extends Error {}

export async function addSchedule(sql: Sql, schedule: MaintenanceSchedule): Promise<void> {
  const { id, next_due_at, enabled, ...fields } = schedule;
  await sql`
    INSERT INTO maintenance_schedules (id, configuration, next_due_at, enabled)
    VALUES (${id}, ${JSON.stringify({ id, ...fields })}::text::jsonb, ${next_due_at}::text::timestamptz, ${enabled})
  `;
}

export async function enableSchedule(sql: Sql, id: string, enabled: boolean): Promise<void> {
  const updated = await sql`UPDATE maintenance_schedules SET enabled = ${enabled} WHERE id = ${id}`;
  if (updated.count !== 1) throw new RecordNotFound("Maintenance schedule does not exist");
}

export async function loadRun(sql: Sql, id: string): Promise<WorkflowSnapshot> {
  const [row] = await sql<{ snapshot: WorkflowSnapshot }[]>`
    SELECT snapshot FROM maintenance_runs WHERE id = ${id}
  `;
  if (!row) throw new RecordNotFound("Workflow run does not exist");
  return row.snapshot;
}

function pendingSnapshot(schedule: ScheduleRow["configuration"], now: string): WorkflowSnapshot {
  const { repository, objective, scenario } = schedule;
  const task = { id: randomUUID(), repository_id: repository.id, objective, created_at: now };
  return {
    repository, task, simulation: scenario.simulation,
    run: { id: randomUUID(), task_id: task.id, state: "pending", created_at: new Date().toISOString() },
    plan: null, transitions: [], attempts: [], approvals: [],
    resume_state: null, active: false, limits: { timeout_seconds: 60, max_context_bytes: 65536 },
    max_attempts: 2, worktree: null, review: null, live: false, failure: null,
  };
}

function advanceSimulation(snapshot: WorkflowSnapshot, scenario: Scenario): number {
  const transition = (current: WorkflowState) => {
    snapshot.transitions.push({
      previous: snapshot.run.state, current, occurred_at: new Date().toISOString(),
    });
    snapshot.run.state = current;
  };
  let checkpoints = 2; // The reference checkpoints stage entry and exit.
  for (const [state, role] of [["scanning", "scanner"], ["planning", "planner"]] as const) {
    transition(state);
    checkpoints++;
    const context = role === "scanner"
      ? { objective: snapshot.task.objective }
      : { objective: snapshot.task.objective, findings: scenario.scanner.findings };
    if (Buffer.byteLength(JSON.stringify(context)) > snapshot.limits.max_context_bytes) {
      snapshot.failure = `Execution stopped during ${state}. Inspect the attempt history.`;
      transition("failed");
      return checkpoints + 1;
    }
    const started_at = new Date().toISOString();
    snapshot.attempts.push({
      execution: {
        id: randomUUID(), run_id: snapshot.run.id, role, attempt: 1, status: "succeeded",
        started_at, finished_at: new Date().toISOString(),
      },
      events: [], output_json: JSON.stringify(scenario[role]), error: null,
    });
    checkpoints += 2;
  }
  snapshot.plan = scenario.planner;
  transition("awaiting_implementation_approval");
  return checkpoints + 1;
}

export async function runDue(sql: Sql, limit: number): Promise<WorkflowSnapshot["run"][]> {
  const now = new Date().toISOString();
  const ids = await sql.begin(async (transaction) => {
    const pending = await transaction<{ run_id: string }[]>`
      SELECT occurrence.run_id FROM maintenance_occurrences AS occurrence
      JOIN maintenance_runs AS run ON run.id = occurrence.run_id
      WHERE run.snapshot->'run'->>'state' = 'pending'
      AND run.snapshot->'active' = 'false'::jsonb
      ORDER BY occurrence.due_at, occurrence.run_id LIMIT ${limit}
    `;
    const due = await transaction<{ id: string; configuration: ScheduleRow["configuration"] }[]>`
      SELECT id, configuration FROM maintenance_schedules
      WHERE enabled AND next_due_at <= ${now}::text::timestamptz
      ORDER BY next_due_at, id LIMIT ${limit - pending.length} FOR UPDATE SKIP LOCKED
    `;
    for (const { id, configuration } of due) {
      const snapshot = pendingSnapshot(configuration, now);
      const { repository, task, run } = snapshot;
      await transaction`
        INSERT INTO maintenance_repositories (id, data)
        VALUES (${repository.id}, ${JSON.stringify(repository)}::text::jsonb) ON CONFLICT DO NOTHING
      `;
      await transaction`
        INSERT INTO maintenance_tasks (id, repository_id, data)
        VALUES (${task.id}, ${repository.id}, ${JSON.stringify(task)}::text::jsonb)
      `;
      await transaction`
        INSERT INTO maintenance_runs (id, task_id, revision, snapshot)
        VALUES (${run.id}, ${task.id}, 0, ${JSON.stringify(snapshot)}::text::jsonb)
      `;
      await transaction`
        INSERT INTO maintenance_occurrences (schedule_id, due_at, run_id)
        SELECT id, next_due_at, ${run.id} FROM maintenance_schedules WHERE id = ${id}
      `;
      const interval = configuration.interval_seconds;
      await transaction`
        UPDATE maintenance_schedules
        SET next_due_at = next_due_at + make_interval(secs => ${interval}::int) *
          (floor(EXTRACT(EPOCH FROM (${now}::text::timestamptz - next_due_at)) / ${interval}::int) + 1)
        WHERE id = ${id}
      `;
      pending.push({ run_id: run.id });
    }
    return pending.map(({ run_id }) => run_id);
  });

  const outcomes: WorkflowSnapshot["run"][] = [];
  for (const id of ids) {
    const run = await sql.begin(async (transaction) => {
      // The mock stage has no external effects. Lock its pending row and save the complete stage atomically.
      const [row] = await transaction<{ snapshot: WorkflowSnapshot; scenario: Scenario }[]>`
        SELECT run.snapshot, schedule.configuration->'scenario' AS scenario
        FROM maintenance_runs AS run
        JOIN maintenance_occurrences AS occurrence ON occurrence.run_id = run.id
        JOIN maintenance_schedules AS schedule ON schedule.id = occurrence.schedule_id
        WHERE run.id = ${id} AND run.snapshot->'run'->>'state' = 'pending'
        AND run.snapshot->'active' = 'false'::jsonb
        FOR UPDATE OF run SKIP LOCKED
      `;
      if (!row) return undefined;
      const checkpoints = advanceSimulation(row.snapshot, scenarioFromJson(JSON.stringify(row.scenario)));
      await transaction`
        UPDATE maintenance_runs SET revision = revision + ${checkpoints}, snapshot = ${JSON.stringify(row.snapshot)}::text::jsonb
        WHERE id = ${id}
      `;
      return row.snapshot.run;
    });
    if (run) outcomes.push(run);
  }
  return outcomes;
}

export interface TaskRow {
  run_id: string;
  objective: string;
  state: string;
  created_at: string;
}

export async function listTasks(sql: Sql): Promise<TaskRow[]> {
  return sql<TaskRow[]>`
    SELECT run.id AS run_id,
           task.data->>'objective' AS objective,
           run.snapshot->'run'->>'state' AS state,
           run.snapshot->'run'->>'created_at' AS created_at
    FROM maintenance_runs AS run
    JOIN maintenance_tasks AS task ON task.id = run.task_id
    ORDER BY run.snapshot->'run'->>'created_at' DESC, run.id
  `;
}

export async function createTask(sql: Sql, objective: string, repositoryPath: string): Promise<string> {
  const repository = { id: randomUUID(), local_path: repositoryPath };
  const task = { id: randomUUID(), repository_id: repository.id, objective, created_at: new Date().toISOString() };
  const run = {
    id: randomUUID(), task_id: task.id, state: "pending" as const, created_at: task.created_at,
  };
  const snapshot: WorkflowSnapshot = {
    repository, task, simulation: { checks: [], diff: "Simulation fixture; no repository diff." },
    run, plan: null, transitions: [], attempts: [], approvals: [],
    resume_state: null, active: false, limits: { timeout_seconds: 60, max_context_bytes: 65536 },
    max_attempts: 2, worktree: null, review: null, live: false, failure: null,
  };
  await sql.begin(async (transaction) => {
    await transaction`
      INSERT INTO maintenance_repositories (id, data)
      VALUES (${repository.id}, ${JSON.stringify(repository)}::text::jsonb)
    `;
    await transaction`
      INSERT INTO maintenance_tasks (id, repository_id, data)
      VALUES (${task.id}, ${repository.id}, ${JSON.stringify(task)}::text::jsonb)
    `;
    await transaction`
      INSERT INTO maintenance_runs (id, task_id, revision, snapshot)
      VALUES (${run.id}, ${task.id}, 0, ${JSON.stringify(snapshot)}::text::jsonb)
    `;
  });
  return run.id;
}
