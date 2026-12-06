import postgres from "postgres";

import type { MaintenanceSchedule } from "./domain.js";
import { migrations } from "./migrations.js";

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
