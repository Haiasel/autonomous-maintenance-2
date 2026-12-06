/// <reference types="node" />
import process from "node:process";

import { listSchedules, migrate, withPostgres } from "./postgres.js";

const usage = "Usage: npm start -- <migrate|schedule-list>";

async function main(args: string[]): Promise<void> {
  const [command, argument, ...rest] = args;
  const knownCommand = command === "migrate" || command === "schedule-list";
  const isHelp = (value: string | undefined) => value === "-h" || value === "--help";

  if ((args.length === 1 && isHelp(command)) ||
      (knownCommand && isHelp(argument) && rest.length === 0)) {
    console.log(usage);
    return;
  }

  if (!knownCommand || argument !== undefined) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }

  const dsn = process.env.AUTOMAINTAINER_DSN;
  if (!dsn) {
    console.error(
      "usage: python -m autonomous_maintenance [-h]\n" +
      "                                        {migrate,schedule-add,schedule-list,schedule-enable,schedule-disable,run-due,report} ...\n" +
      "python -m autonomous_maintenance: error: Set AUTOMAINTAINER_DSN to the PostgreSQL connection string",
    );
    process.exitCode = 2;
    return;
  }

  try {
    if (command === "migrate") {
      await withPostgres(dsn, migrate);
    } else {
      const schedules = await withPostgres(dsn, listSchedules);
      for (const { id, enabled, next_due_at, name } of schedules) {
        console.log(`${id}  ${enabled ? "enabled" : "disabled"}  ${next_due_at}  ${name}`);
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

await main(process.argv.slice(2));
