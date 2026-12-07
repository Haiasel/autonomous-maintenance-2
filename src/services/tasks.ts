import { randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runHarness } from "../ai/harness.js";
import { decodePlan, planningPrompt } from "../ai/planning.js";
import { defaultHarness } from "../config/agents.js";
import { getConfiguration } from "../config/settings.js";
import type { Sql } from "../database/postgres.js";
import type { TaskRow, WorkflowSnapshot, WorkflowState } from "../types/domain.js";

export async function listTasks(sql: Sql): Promise<TaskRow[]> {
  return sql<TaskRow[]>`
    SELECT run.id AS run_id,
           task.data->>'objective' AS objective,
           run.snapshot->'run'->>'state' AS state,
           run.snapshot->'run'->>'created_at' AS created_at,
           run.snapshot->'plan' AS plan,
           run.snapshot->'simulation' AS simulation,
           run.snapshot->'review' AS review
    FROM maintenance_runs AS run
    JOIN maintenance_tasks AS task ON task.id = run.task_id
    ORDER BY run.snapshot->'run'->>'created_at' DESC, run.id
  `;
}

export async function approveTask(
  sql: Sql,
  runId: string,
  gate: "implementation" | "final_review",
  report: (text: string) => void = () => {},
): Promise<void> {
  await sql.begin(async (transaction) => {
    const expectedState = gate === "implementation"
      ? "awaiting_implementation_approval" : "awaiting_approval";
    const [row] = await transaction<{ snapshot: WorkflowSnapshot }[]>`
      SELECT snapshot FROM maintenance_runs
      WHERE id = ${runId} AND snapshot->'run'->>'state' = ${expectedState}
      AND snapshot->'active' = 'false'::jsonb
      FOR UPDATE
    `;
    if (!row) throw new Error("Task is not waiting for this approval");
    const snapshot = row.snapshot;
    const transition = (current: WorkflowState) => {
      snapshot.transitions.push({ previous: snapshot.run.state, current, occurred_at: new Date().toISOString() });
      snapshot.run.state = current;
    };
    snapshot.approvals.push({
      id: randomUUID(), run_id: runId, gate, decision: "approved", actor: "UI operator",
      decided_at: new Date().toISOString(), rationale: null, review_digest: null,
    });
    if (gate === "implementation") {
      const agents = snapshot.optional_agents ?? (await getConfiguration(transaction)).agents;
      const harness = snapshot.harness ?? defaultHarness;
      snapshot.harness = harness;
      snapshot.optional_agents = agents;
      const root = snapshot.repository.local_path;
      const worktree = await mkdtemp(join(tmpdir(), "maintenance-worktree-"));
      await rm(worktree, { recursive: true, force: true });
      execFileSync("git", ["-C", root, "worktree", "add", "--detach", worktree, "HEAD"], { stdio: "ignore" });
      snapshot.worktree = { repository: root, base_commit: execFileSync("git", ["-C", worktree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), path: worktree };
      transition("implementing");
      report(`Implementing with ${harness}…`);
      const diffBefore = await runHarness(harness, worktree, `Implement the approved plan for this objective: ${snapshot.task.objective}. Plan: ${JSON.stringify(snapshot.plan)}. Make the requested changes in this worktree. Do not commit or push.`, report, true);
      const diff = execFileSync("git", ["-C", worktree, "diff", "--"], { encoding: "utf8", maxBuffer: 2_000_000 });
      const digest = createHash("sha256").update(diff).digest("hex");
      snapshot.review = { diff, digest, checks: [] };

      if (agents.includes("tester") && harness === "claude") {
        transition("testing");
        snapshot.review.checks.push({ name: "Project tests and build", status: "skipped", output: "Claude Code uses file tools only and cannot run shell commands." });
      } else if (agents.includes("tester")) {
        report("Running project tests and build…");
        transition("testing");
        const testOutput = await runHarness(harness, worktree, "Inspect the project and run its appropriate existing test and build checks. Do not modify files. Report the exact commands and their outcomes.", report);
        snapshot.review.checks.push({ name: "Project tests and build", status: "reported", output: testOutput });
        snapshot.attempts.push({ execution: { id: randomUUID(), run_id: runId, role: "tester", attempt: 1, status: "succeeded", started_at: new Date().toISOString(), finished_at: new Date().toISOString() }, events: [], output_json: JSON.stringify({ summary: testOutput, failures: [] }), error: null });
      }
      if (agents.some((agent) => agent !== "tester")) transition("reviewing");
      if (agents.includes("security")) {
        report("Reviewing security…");
        snapshot.review.security_review = await runHarness(harness, worktree, "Review the local changes against HEAD, including new files, for security regressions. Use read-only source inspection. Report findings with severity, file and line, impact, and defensive remediation. State any limits of the review. Do not modify files, create exploits, or probe running services.\n" + diff, report);
      }
      if (agents.includes("reviewer")) {
        report("Reviewing correctness…");
        const reviewOutput = await runHarness(harness, worktree, `Review this actual diff and any new files for correctness and risks. Return concise findings.\n${diff}`, report);
        snapshot.review.correctness_review = reviewOutput;
        snapshot.attempts.push({ execution: { id: randomUUID(), run_id: runId, role: "reviewer", attempt: 1, status: "succeeded", started_at: new Date().toISOString(), finished_at: new Date().toISOString() }, events: [], output_json: JSON.stringify({ feedback: reviewOutput }), error: null });
      }
      if (agents.includes("test_coverage")) {
        report("Reviewing test coverage…");
        snapshot.review.test_review = await runHarness(harness, worktree, `Independently review test coverage for the changes in this worktree, including new files. Review the existing tests and prior check output. Run focused existing tests if needed. Report regressions, missing coverage with suggested test cases, and commands you ran. Do not modify files.\n\nPrior check output:\n${snapshot.review.checks[0]?.output ?? "The separate tests and build agent was disabled."}`, report);
      }
      snapshot.attempts.push({ execution: { id: randomUUID(), run_id: runId, role: "developer", attempt: 1, status: "succeeded", started_at: new Date().toISOString(), finished_at: new Date().toISOString() }, events: [], output_json: JSON.stringify({ summary: diffBefore, changed_files: execFileSync("git", ["-C", worktree, "diff", "--name-only"], { encoding: "utf8" }).trim().split("\n").filter(Boolean) }), error: null });
      transition("awaiting_approval");
    } else {
      transition("completed");
    }
    await transaction`
      UPDATE maintenance_runs SET revision = revision + ${snapshot.transitions.length},
        snapshot = ${JSON.stringify(snapshot)}::text::jsonb
      WHERE id = ${runId}
    `;
  });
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

export async function acceptTask(sql: Sql, runId: string, report: (text: string) => void = () => {}): Promise<void> {
  await sql.begin(async (transaction) => {
    const [row] = await transaction<{ snapshot: WorkflowSnapshot }[]>`
      SELECT snapshot FROM maintenance_runs
      WHERE id = ${runId} AND snapshot->'run'->>'state' = 'pending'
      AND snapshot->'active' = 'false'::jsonb
      FOR UPDATE
    `;
    if (!row) throw new Error("Task is no longer pending");
    const snapshot = row.snapshot;
    const { agents, harness } = await getConfiguration(transaction);
    snapshot.optional_agents = agents;
    snapshot.harness = harness;
    const started = new Date().toISOString();
    report(`Planning with ${harness}…`);
    const root = snapshot.repository.local_path;
    const output = await runHarness(harness, root, planningPrompt(snapshot.task.objective), report);
    const plan = await decodePlan(output, root);
    snapshot.transitions.push({ previous: snapshot.run.state, current: "scanning", occurred_at: started });
    snapshot.transitions.push({ previous: "scanning", current: "planning", occurred_at: new Date().toISOString() });
    snapshot.transitions.push({ previous: "planning", current: "awaiting_implementation_approval", occurred_at: new Date().toISOString() });
    snapshot.run.state = "awaiting_implementation_approval";
    snapshot.plan = plan;
    snapshot.live = true;
    snapshot.attempts.push({ execution: { id: randomUUID(), run_id: runId, role: "planner", attempt: 1, status: "succeeded", started_at: started, finished_at: new Date().toISOString() }, events: [], output_json: JSON.stringify(plan), error: null });
    await transaction`
      UPDATE maintenance_runs SET revision = revision + 3,
        snapshot = ${JSON.stringify(snapshot)}::text::jsonb
      WHERE id = ${runId}
    `;
  });
}
