import type { Scenario } from "../types/domain.js";

const summary = "No changes in the default simulation.";
const defaults: Scenario = {
  simulation: { checks: [], diff: "Simulation fixture; no repository diff." },
  scanner: { findings: [] },
  planner: { summary, steps: [] },
  developer: { summary, changed_files: [] },
  tester: { summary: "No simulated checks supplied.", failures: [] },
  reviewer: { verdict: "acceptable", feedback: [] },
  security: { findings: [] },
};

type Decoder = (value: unknown) => unknown;

function invalid(): never {
  throw new Error("Invalid maintenance scenario");
}

function text(value: unknown): string {
  return typeof value === "string" ? value : invalid();
}

function nonempty(value: unknown): string {
  return text(value).trim() || invalid();
}

function positive(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : invalid();
}

function oneOf(...choices: string[]): Decoder {
  return (value) => choices.includes(text(value)) ? value : invalid();
}

function array(decode: Decoder): Decoder {
  return (value) => Array.isArray(value) ? value.map(decode) : invalid();
}

function object(shape: Record<string, Decoder>, fallback?: Record<string, unknown>): Decoder {
  return (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
    const record = value as Record<string, unknown>;
    if (Object.keys(record).some((key) => !Object.hasOwn(shape, key))) invalid();
    return Object.fromEntries(Object.entries(shape).map(([key, decode]) => [
      key, fallback && !Object.hasOwn(record, key) ? fallback[key] : decode(record[key]),
    ]));
  };
}

const evidence = object({ file: nonempty, line: positive, observation: nonempty });
const finding = { title: nonempty, evidence };
const decodeScenario = object({
  simulation: object({
    checks: array(object({ name: nonempty, status: oneOf("passed", "failed", "skipped"), output: text })),
    diff: nonempty,
  }),
  scanner: object({ findings: array(object(finding)) }),
  planner: object({
    summary: nonempty,
    steps: array(object({ change: nonempty, files: array(nonempty), verification: nonempty })),
  }),
  developer: object({ summary: nonempty, changed_files: array(nonempty) }),
  tester: object({ summary: nonempty, failures: array(nonempty) }),
  reviewer: object({ verdict: oneOf("acceptable", "changes_requested"), feedback: array(object(finding)) }),
  security: object({ findings: array(object({ ...finding, remediation: nonempty })) }),
}, { ...defaults });

export function scenarioFromJson(contents = "{}"): Scenario {
  return decodeScenario(JSON.parse(contents)) as Scenario;
}
