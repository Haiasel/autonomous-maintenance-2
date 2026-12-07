import { lstat } from "node:fs/promises";
import { join } from "node:path";

import type { Plan, StructuredPlan } from "../types/domain.js";

export function planningPrompt(objective: string): string {
  return `Inspect the current repository read-only and propose an implementation plan for human approval.
Return only a JSON object with this shape:
{
  "summary": "A short summary",
  "steps": [
    {
      "change": "Describe the concrete change",
      "files": [{"path": "repository/relative/path", "status": "existing or new"}],
      "verification": "Give a command or manual check and its expected result"
    }
  ],
  "assumptions": [],
  "open_questions": []
}
Put steps in implementation order. Name the relevant files for each step. Use status "existing" only for files you confirmed are present in this checkout and "new" only for proposed files that are absent. Do not list directories. If the objective is ambiguous, record assumptions and open questions as strings instead of inventing details. Use empty arrays for assumptions or questions when there are none. If no change can be planned, explain why in the summary and leave steps empty.

Objective:
${objective}`;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function notes(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(nonblank);
}

async function validFile(file: unknown, root: string): Promise<boolean> {
  if (!record(file) || !nonblank(file.path) || (file.status !== "existing" && file.status !== "new")) {
    return false;
  }
  if (/[\\:\x00-\x1f]/u.test(file.path)) return false;
  const parts = file.path.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
    return false;
  }

  let path = root;
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    try {
      const entry = await lstat(path);
      if (index === parts.length - 1) return file.status === "existing" && entry.isFile();
      if (!entry.isDirectory()) return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" && file.status === "new";
    }
  }
  return false;
}

export async function decodePlan(output: string, root: string): Promise<Plan> {
  const fallback = { summary: output, steps: [] };
  let value: unknown;
  try {
    const fenced = /^\s*```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(output);
    value = JSON.parse(fenced ? fenced[1] : output);
  } catch {
    return fallback;
  }
  if (!record(value) || !nonblank(value.summary) || !Array.isArray(value.steps)
      || !notes(value.assumptions) || !notes(value.open_questions)) return fallback;

  const steps: StructuredPlan["steps"] = [];
  for (const step of value.steps) {
    if (!record(step) || !nonblank(step.change) || !nonblank(step.verification)
        || !Array.isArray(step.files) || !step.files.length) return fallback;
    const files: StructuredPlan["steps"][number]["files"] = [];
    for (const file of step.files) {
      if (!await validFile(file, root)) return fallback;
      files.push({ path: file.path, status: file.status });
    }
    steps.push({ change: step.change, files, verification: step.verification });
  }
  return { summary: value.summary, steps, assumptions: value.assumptions, open_questions: value.open_questions };
}
