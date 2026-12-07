import postgres from "postgres";

import { migrations } from "./migrations.js";

export type Sql = ReturnType<typeof postgres>;

export async function withPostgres<T>(
  dsn: string,
  operation: (sql: Sql) => Promise<T>,
): Promise<T> {
  let sql: Sql | undefined;
  try {
    sql = postgres(dsn, {
      max: 1,
      connect_timeout: 5,
      connection: { statement_timeout: 5000, lock_timeout: 4000 },
      onnotice: () => {},
    });
    return await operation(sql);
  } catch (error) {
    if (error instanceof Error && error.name === "PostgresError" && "code" in error) {
      throw new Error(`PostgreSQL checkpoint operation failed (${error.code})`);
    }
    throw error;
  } finally {
    await sql?.end({ timeout: 5 });
  }
}

export async function migrate(sql: Sql): Promise<void> {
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
