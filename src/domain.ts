export type WorkflowState =
  | "pending" | "scanning" | "planning" | "awaiting_implementation_approval"
  | "implementing" | "testing" | "reviewing" | "awaiting_approval"
  | "completed" | "failed" | "cancelled" | "paused";

interface Repository {
  id: string;
  local_path: string;
}

interface Task {
  id: string;
  repository_id: string;
  objective: string;
  created_at: string;
}

export interface WorkflowRun {
  id: string;
  task_id: string;
  state: WorkflowState;
  created_at: string;
}

interface LegacyPlan {
  summary: string;
  steps: { change: string; files: string[]; verification: string }[];
}

export interface StructuredPlan {
  summary: string;
  steps: {
    change: string;
    files: { path: string; status: "existing" | "new" }[];
    verification: string;
  }[];
  assumptions: string[];
  open_questions: string[];
}

export type Plan = LegacyPlan | StructuredPlan;

interface CheckResult {
  name: string;
  status: "passed" | "failed" | "skipped";
  output: string;
}

interface Simulation {
  checks: CheckResult[];
  diff: string;
}

interface ReportedFinding {
  title: string;
  evidence: { file: string; line: number; observation: string };
}

export interface Scenario {
  simulation: Simulation;
  scanner: { findings: ReportedFinding[] };
  planner: LegacyPlan;
  developer: { summary: string; changed_files: string[] };
  tester: { summary: string; failures: string[] };
  reviewer: { verdict: "acceptable" | "changes_requested"; feedback: ReportedFinding[] };
  security: { findings: (ReportedFinding & { remediation: string })[] };
}

export interface MaintenanceSchedule {
  id: string;
  name: string;
  repository: Repository;
  objective: string;
  interval_seconds: number;
  next_due_at: string;
  enabled: boolean;
  scenario: Scenario;
}

interface Attempt {
  execution: {
    id: string;
    run_id: string;
    role: "scanner" | "planner" | "developer" | "tester" | "reviewer" | "security";
    attempt: number;
    status: "running" | "succeeded" | "failed" | "cancelled" | "timed_out";
    started_at: string;
    finished_at: string | null;
  };
  events: { execution_id: string; sequence: number; kind: string; occurred_at: string }[];
  output_json: string | null;
  error: string | null;
}

interface Approval {
  id: string;
  run_id: string;
  gate: "implementation" | "final_review";
  decision: "approved" | "rejected";
  actor: string;
  decided_at: string;
  rationale: string | null;
  review_digest: string | null;
}

export const harnesses = ["codex", "claude"] as const;
export type Harness = typeof harnesses[number];
export const defaultHarness: Harness = "codex";

export const optionalAgents = ["tester", "security", "reviewer", "test_coverage"] as const;
export type OptionalAgent = typeof optionalAgents[number];

export interface WorkflowSnapshot {
  repository: Repository;
  task: Task;
  simulation: Simulation;
  run: WorkflowRun;
  plan: Plan | null;
  transitions: { previous: WorkflowState; current: WorkflowState; occurred_at: string }[];
  attempts: Attempt[];
  approvals: Approval[];
  resume_state: WorkflowState | null;
  active: boolean;
  limits: { timeout_seconds: number; max_context_bytes: number };
  max_attempts: number;
  worktree: { repository: string; base_commit: string; path: string } | null;
  review: { diff: string; digest: string; checks: (Omit<CheckResult, "status"> & { status: CheckResult["status"] | "reported" })[]; correctness_review?: string; test_review?: string; security_review?: string } | null;
  harness?: Harness;
  optional_agents?: OptionalAgent[];
  live: boolean;
  failure: string | null;
}
