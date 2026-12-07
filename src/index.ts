/// <reference types="node" />
import { randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";

import { help } from "./cli/help.js";
import { migrate, withPostgres } from "./database/postgres.js";
import { addSchedule, enableSchedule, listSchedules, loadRun, runDue } from "./services/schedules.js";
import { renderReport } from "./services/reporting.js";
import { scenarioFromJson } from "./services/scenario.js";
import { startWebServer } from "./http/server.js";

type Command = Exclude<keyof typeof help, "">;

const program = "autonomous-maintenance";
const commands = Object.keys(help).filter(Boolean);
const flags = {
  "schedule-add": ["objective", "interval-seconds", "first-due", "scenario"],
  "run-due": ["limit"],
} as const;
const positionals = {
  "schedule-add": ["name", "repository"],
  "schedule-enable": ["schedule_id"],
  "schedule-disable": ["schedule_id"],
  report: ["run_id"],
} as const;

class ArgumentError extends Error {
  constructor(message: string, readonly command: Command | "" = "") {
    super(message);
  }
}

function repr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  const escaped = value.replaceAll("\\", "\\\\").replaceAll(quote, "\\" + quote)
    .replaceAll("\n", "\\n").replaceAll("\r", "\\r").replaceAll("\t", "\\t");
  return quote + escaped + quote;
}

function integer(value: string, flag: string, command: Command): number {
  if (!/^[+-]?\d(?:_?\d)*$/.test(value.trim())) {
    throw new ArgumentError(`argument --${flag}: invalid int value: ${repr(value)}`, command);
  }
  return Number(value.replaceAll("_", ""));
}

function uuid(value: string, name: string, command: Command): string {
  const raw = value.replaceAll("urn:", "").replaceAll("uuid:", "")
    .replace(/^[{}]+|[{}]+$/g, "").replaceAll("-", "");
  if (!/^[a-f\d]{32}$/i.test(raw)) {
    throw new ArgumentError(`argument ${name}: invalid UUID value: ${repr(value)}`, command);
  }
  return raw.toLowerCase().replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

function isoDate(value: string, command: Command): { value: string; naive?: string } {
  const match = /^(\d{4})-?(\d{2})-?(\d{2})(?:.(\d{2})(?::?(\d{2}))?(?::?(\d{2}))?(?:[.,](\d+))?(Z|[+-]\d{2}(?::?\d{2})?)?)?$/.exec(value);
  if (match) {
    const [, year, month, day, hour = "00", minute = "00", second = "00", fraction, zone] = match;
    const date = `${year}-${month}-${day}`;
    const timestamp = `${date}T${hour}:${minute}:${second}`;
    const parsed = new Date(timestamp + "Z");
    if (year !== "0000" && Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(timestamp)) {
      const micro = fraction?.slice(0, 6).padEnd(6, "0");
      if (!zone) {
        const parts = [year, month, day, hour, minute].map(Number);
        if (Number(second) || Number(micro)) parts.push(Number(second));
        if (Number(micro)) parts.push(Number(micro));
        return { value: timestamp, naive: `datetime.datetime(${parts.join(", ")})` };
      }
      const offset = zone === "Z" ? "+00:00" : zone.length === 3 ? zone + ":00"
        : zone.length === 5 ? zone.slice(0, 3) + ":" + zone.slice(3) : zone;
      if (Number(offset.slice(1, 3)) < 24 && Number(offset.slice(4)) < 60) {
        return { value: timestamp + (micro ? "." + micro : "") + offset };
      }
    }
  }
  throw new ArgumentError(`argument --first-due: invalid fromisoformat value: ${repr(value)}`, command);
}

function parse(args: string[]) {
  const [name, ...tail] = args;
  if (name === "-h" || name === "--help") return { help: help[""] } as const;
  if (!name || name.startsWith("-")) {
    throw new ArgumentError("the following arguments are required: command");
  }
  if (!commands.includes(name)) {
    throw new ArgumentError(`argument command: invalid choice: ${repr(name)} (choose from ${commands.map(repr).join(", ")})`);
  }
  const command = name as Command;
  const allowed: readonly string[] = flags[command as keyof typeof flags] ?? [];
  const required: readonly string[] = positionals[command as keyof typeof positionals] ?? [];
  const values: string[] = [];
  const options = new Map<string, string>();
  const extra: string[] = [];
  let positionalOnly = false;
  for (let index = 0; index < tail.length; index++) {
    const word = tail[index];
    if (!positionalOnly && word === "--") {
      positionalOnly = true;
    } else if (!positionalOnly && (word === "-h" || word === "--help")) {
      return { help: help[command] } as const;
    } else if (!positionalOnly && word.startsWith("--")) {
      const [prefix, inline] = word.slice(2).split(/=(.*)/s, 2);
      const matches = allowed.filter((flag) => flag.startsWith(prefix));
      const flag = allowed.includes(prefix) ? prefix : matches.length === 1 ? matches[0] : undefined;
      if (!flag) {
        extra.push(word);
        continue;
      }
      const value = inline ?? tail[++index];
      if (value === undefined || (inline === undefined && /^-[^\d]/.test(value))) {
        throw new ArgumentError(`argument --${flag}: expected one argument`, command);
      }
      options.set(flag, value);
    } else if (values.length < required.length) {
      values.push(word);
    } else {
      extra.push(word);
    }
  }
  const missing = required.slice(values.length);
  const requiredFlags = command === "schedule-add"
    ? ["objective", "interval-seconds"].filter((key) => !options.has(key)).map((key) => "--" + key)
    : [];
  const id = values[0] && (command === "report" || command === "schedule-enable" || command === "schedule-disable")
    ? uuid(values[0], required[0], command) : undefined;
  const limitValue = options.get("limit");
  const limit = limitValue === undefined ? 10 : integer(limitValue, "limit", command);
  const intervalValue = options.get("interval-seconds");
  const interval = intervalValue === undefined ? 0 : integer(intervalValue, "interval-seconds", command);
  const firstDueValue = options.get("first-due");
  const firstDue = firstDueValue === undefined ? undefined : isoDate(firstDueValue, command);
  if (missing.length || requiredFlags.length) {
    throw new ArgumentError(`the following arguments are required: ${[...missing, ...requiredFlags].join(", ")}`, command);
  }
  if (extra.length) throw new ArgumentError(`unrecognized arguments: ${extra.join(" ")}`);
  return { command, values, options, id, limit, interval, firstDue } as const;
}

async function resolveRepository(path: string): Promise<string> {
  const absolute = resolve(path);
  try {
    return await realpath(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return join(await resolveRepository(dirname(absolute)), basename(absolute));
  }
}

function validation(field: string, message: string, type: string, value: string, inputType: string): string {
  return `${field}\n  ${message} [type=${type}, input_value=${value}, input_type=${inputType}]\n`
    + `    For further information visit https://errors.pydantic.dev/2.14/v/${type}`;
}

async function readScenario(path: string | undefined) {
  if (!path) return scenarioFromJson();
  try {
    return scenarioFromJson(await readFile(path, "utf8"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new Error(`[Errno 2] No such file or directory: ${repr(path)}`);
    if (code === "EISDIR") throw new Error(`[Errno 21] Is a directory: ${repr(path)}`);
    if (code === "EACCES") throw new Error(`[Errno 13] Permission denied: ${repr(path)}`);
    throw error;
  }
}

async function main(args: string[]): Promise<void> {
  if (args.length === 0) {
    const dsn = process.env.AUTOMAINTAINER_DSN;
    if (!dsn) {
      console.error("Set AUTOMAINTAINER_DSN to the PostgreSQL connection string");
      process.exitCode = 1;
      return;
    }
    await startWebServer(dsn);
    return;
  }
  try {
    const parsed = parse(args);
    if ("help" in parsed) {
      process.stdout.write(parsed.help!);
      return;
    }
    const dsn = process.env.AUTOMAINTAINER_DSN;
    if (!dsn) throw new ArgumentError("Set AUTOMAINTAINER_DSN to the PostgreSQL connection string");
    const { command, values, options, id, limit, interval, firstDue } = parsed;
    switch (command) {
      case "migrate":
        await withPostgres(dsn, migrate);
        break;
      case "schedule-list":
        for (const schedule of await withPostgres(dsn, listSchedules)) {
          console.log(`${schedule.id}  ${schedule.enabled ? "enabled" : "disabled"}  ${schedule.next_due_at}  ${schedule.name}`);
        }
        break;
      case "schedule-add": {
        const scenario = await readScenario(options.get("scenario"));
        const name = values[0].trim();
        const repository = { id: randomUUID(), local_path: await resolveRepository(values[1]) };
        const objective = options.get("objective")!.trim();
        const errors: string[] = [];
        for (const [field, raw] of [["name", values[0]], ["objective", options.get("objective")!]]) {
          if (!raw.trim()) errors.push(validation(field, "String should have at least 1 character", "string_too_short", repr(raw), "str"));
        }
        if (interval < 1 || interval > 31_536_000) {
          const bound = interval < 1 ? 1 : 31_536_000;
          const direction = interval < 1 ? "greater" : "less";
          errors.push(validation("interval_seconds", `Input should be ${direction} than or equal to ${bound}`, `${direction}_than_equal`, String(interval), "int"));
        }
        if (firstDue?.naive) {
          errors.push(validation("next_due_at", "Input should have timezone info", "timezone_aware", firstDue.naive, "datetime"));
        }
        if (errors.length) {
          throw new Error(`${errors.length} validation error${errors.length === 1 ? "" : "s"} for MaintenanceSchedule\n${errors.join("\n")}`);
        }
        const schedule = {
          id: randomUUID(), name, repository, objective, interval_seconds: interval,
          next_due_at: firstDue?.value ?? new Date().toISOString(), enabled: true, scenario,
        };
        await withPostgres(dsn, (sql) => addSchedule(sql, schedule));
        console.log(schedule.id);
        break;
      }
      case "schedule-enable":
      case "schedule-disable":
        await withPostgres(dsn, (sql) => enableSchedule(sql, id!, command === "schedule-enable"));
        break;
      case "run-due":
        if (limit < 1 || limit > 100) throw new Error("Batch size must be an integer from 1 to 100");
        for (const run of await withPostgres(dsn, (sql) => runDue(sql, limit))) {
          console.log(`${run.id}  ${run.state}`);
        }
        break;
      case "report":
        process.stdout.write(renderReport(await withPostgres(dsn, (sql) => loadRun(sql, id!))));
        break;
    }
  } catch (error) {
    if (error instanceof ArgumentError) {
      const usage = help[error.command].split("\n\n", 1)[0];
      console.error(`${usage}\n${program}${error.command ? " " + error.command : ""}: error: ${error.message}`);
      process.exitCode = 2;
    } else {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}

await main(process.argv.slice(2));
