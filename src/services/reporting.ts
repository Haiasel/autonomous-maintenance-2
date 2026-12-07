import type { WorkflowSnapshot } from "../types/domain.js";

const sections = {
  scanner: "Findings",
  planner: "Proposed changes",
  developer: "Implementation summary",
  tester: "Test interpretation",
  reviewer: "Review recommendation",
  security: "Defensive review",
} as const;

function block(value: string, language = "text"): string {
  const size = Math.max(3, ...Array.from(value.matchAll(/`+/g), ([run]) => run.length + 1));
  const fence = "`".repeat(size);
  return `${fence}${language}\n${value}\n${fence}`;
}

function timestamp(value: string): string {
  return value.replace(/\.(\d{1,6})(?=Z|[+-]\d\d:\d\d$)/, (_, fraction: string) =>
    Number(fraction) ? "." + fraction.padEnd(6, "0") : "",
  ).replace(/Z$/, "+00:00");
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function renderReport(snapshot: WorkflowSnapshot): string {
  const { run, task, approvals, attempts, failure, review, worktree, simulation } = snapshot;
  const mode = snapshot.live
    ? "Live Codex run. Approved edits use a detached worktree."
    : worktree
      ? "Worktree run. Planning and review outputs come from mocks. Git checks are observed."
      : "Simulation. Role outputs and check results come from fixtures.";
  const lines = [
    "# Maintenance report", "", `- Run ID \`${run.id}\``, `- State \`${run.state}\``,
    `- Created ${timestamp(run.created_at)}`, `- ${mode}`, "",
    "## Objective", "", block(task.objective), "", "## Approval history", "",
  ];
  for (const approval of approvals) {
    lines.push(
      `### ${capitalize(approval.gate.replaceAll("_", " "))}`, "",
      `\`${approval.decision}\` at ${timestamp(approval.decided_at)}`, "",
      block(`Actor: ${approval.actor}\nRationale: ${approval.rationale || "None recorded"}`), "",
    );
    if (approval.review_digest) {
      lines.push(`Accepted diff digest \`${approval.review_digest}\`.`, "");
    }
  }
  if (!approvals.length) lines.push("No approvals recorded.", "");
  if (run.state === "awaiting_implementation_approval" || run.state === "awaiting_approval") {
    lines.push("This run is waiting for a maintainer decision.", "");
  }
  if (failure) lines.push("## Run stopped", "", block(failure), "");
  lines.push("## Execution history", "");
  if (!attempts.length) lines.push("No agent executions recorded.", "");

  const succeeded = new Map<string, string>();
  for (const { execution, events, error, output_json } of attempts) {
    lines.push(
      `- ${capitalize(execution.role)} attempt ${execution.attempt} \`${execution.status}\` with ${events.length} recorded events.`,
    );
    if (error) lines.push("", block(error), "");
    if (execution.status === "succeeded" && output_json !== null) {
      succeeded.set(execution.role, output_json);
    }
  }
  lines.push("");
  for (const [role, title] of Object.entries(sections)) {
    const output = succeeded.get(role);
    if (output !== undefined) {
      lines.push(`## ${title}`, "", block(JSON.stringify(JSON.parse(output), null, 2), "json"), "");
    }
  }
  if (review) {
    lines.push("## Reviewed changes", "", `Diff SHA-256 \`${review.digest}\`.`, "");
  }
  const checks = review?.checks ?? (!worktree && succeeded.has("tester") ? simulation.checks : []);
  if (checks.length) {
    lines.push("## Recorded checks", "");
    for (const check of checks) {
      lines.push("", block(`${check.name} [${check.status}]\n${check.output}`), "");
    }
  }
  return lines.join("\n").trimEnd() + "\n";
}
