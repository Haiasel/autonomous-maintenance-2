import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";

type Task = {
  run_id: string;
  objective: string;
  state: string;
  created_at: string;
  plan: {
    summary: string;
    steps: { change: string; files: (string | { path: string; status: "existing" | "new" })[]; verification: string }[];
    assumptions?: string[];
    open_questions?: string[];
  } | null;
  simulation: { diff: string; checks: { name: string; status: string; output: string }[] };
  review: { diff: string; digest: string; checks: { name: string; status: string; output: string }[]; correctness_review?: string; test_review?: string; security_review?: string } | null;
};

const optionalAgents = [
  ["tester", "Tests and build"],
  ["security", "Security review"],
  ["reviewer", "Correctness review"],
  ["test_coverage", "Test coverage review"],
] as const;
type OptionalAgent = typeof optionalAgents[number][0];

type Harness = "codex" | "claude";

function Configuration() {
  const [harness, setHarness] = useState<Harness>("codex");
  const [agents, setAgents] = useState<OptionalAgent[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch("/api/configuration", { signal: controller.signal });
        if (!response.ok) throw new Error(await response.text());
        const configuration = await response.json() as { agents: OptionalAgent[]; harness: Harness };
        if (!controller.signal.aborted) {
          setAgents(configuration.agents);
          setHarness(configuration.harness);
        }
      } catch (reason) {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Could not load configuration");
      }
    })();
    return () => controller.abort();
  }, []);

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setSaved(false);
    setError("");
    try {
      const response = await fetch("/api/configuration", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agents, harness }),
      });
      if (!response.ok) throw new Error(await response.text());
      setSaved(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save configuration");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="panel configuration" aria-labelledby="workflow-heading">
      <h2 id="workflow-heading">Workflow settings</h2>
      <p className="muted">Your selection applies when a task starts planning. Planning and implementation are required.</p>
      {agents === null ? (!error && <p role="status">Loading configuration…</p>) : (
        <form onSubmit={save}>
          <label className="harness-field">
            Harness
            <select value={harness} disabled={saving} onChange={(event) => {
              setHarness(event.target.value === "claude" ? "claude" : "codex");
              setSaved(false);
            }}>
              <option value="codex">Codex</option>
              <option value="claude">Claude Code</option>
            </select>
          </label>
          {harness === "claude" && <p className="muted">Claude Code requires the Claude CLI on the server. It uses file tools, so shell-based tests and builds are skipped.</p>}
          <fieldset disabled={saving}>
            <legend>Optional agents</legend>
            {optionalAgents.map(([id, label]) => (
              <label className="agent-choice" key={id}>
                <input type="checkbox" checked={agents.includes(id)} onChange={(event) => {
                  setAgents(event.target.checked ? [...agents, id] : agents.filter((agent) => agent !== id));
                  setSaved(false);
                }} />
                {label}
              </label>
            ))}
          </fieldset>
          <div className="form-actions">
            <button disabled={saving}>{saving ? "Saving…" : "Save configuration"}</button>
            {saved && <p className="feedback" role="status">Configuration saved.</p>}
            {error && <p className="feedback error" role="alert">{error}</p>}
          </div>
        </form>
      )}
      {agents === null && error && <p className="feedback error" role="alert">{error}</p>}
    </section>
  );
}

type RunLog = { active: boolean; lines: string[] };
type ProgressEvent =
  | { type: "snapshot"; logs: Record<string, RunLog> }
  | { type: "start" | "finish" | "remove"; runId: string }
  | { type: "lines"; runId: string; lines: string[] };

function AgentLog({ log, connected }: { log: RunLog; connected: boolean }) {
  const panel = useRef<HTMLPreElement>(null);
  const follow = useRef(true);
  const [expanded, setExpanded] = useState(log.active);

  useEffect(() => {
    if (log.active) setExpanded(true);
  }, [log.active]);

  useEffect(() => {
    if (expanded && follow.current && panel.current) panel.current.scrollTop = panel.current.scrollHeight;
  }, [expanded, log.lines]);

  return (
    <details className="agent-log" open={expanded} onToggle={(event) => {
      setExpanded(event.currentTarget.open);
      if (event.currentTarget.open) follow.current = true;
    }}>
      <summary>Agent log {log.active && (connected ? "· Live" : "· Reconnecting…")}</summary>
      <pre ref={panel} tabIndex={0} aria-label="Latest 200 agent log lines" onScroll={(event) => {
        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
        follow.current = scrollHeight - scrollTop - clientHeight < 16;
      }}>{log.lines.join("\n")}</pre>
    </details>
  );
}

function App() {
  const [page, setPage] = useState<"tasks" | "configuration">("tasks");
  const [logs, setLogs] = useState<Record<string, RunLog>>({});
  const [connected, setConnected] = useState(false);
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [submission, setSubmission] = useState<{ message: string; error?: boolean } | null>(null);
  const [actionError, setActionError] = useState<{ runId: string; message: string } | null>(null);
  const refreshVersion = useRef(0);
  const appliedRefresh = useRef(0);
  const [objective, setObjective] = useState("");
  const [repository, setRepository] = useState(".");
  const [submitting, setSubmitting] = useState(false);
  const [accepting, setAccepting] = useState<string | null>(null);

  async function refresh() {
    const version = ++refreshVersion.current;
    try {
      const response = await fetch("/api/tasks");
      if (!response.ok) throw new Error(await response.text());
      const runs = await response.json() as Task[];
      if (version <= appliedRefresh.current) return;
      appliedRefresh.current = version;
      setTasks(runs);
      setLoadError("");
    } catch (reason) {
      if (version <= appliedRefresh.current) return;
      appliedRefresh.current = version;
      setLoadError(reason instanceof Error ? reason.message : "Could not load tasks");
    }
  }

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => {
      window.clearInterval(timer);
      appliedRefresh.current = refreshVersion.current;
    };
  }, []);

  useEffect(() => {
    if (page !== "tasks") return;
    const source = new EventSource("/api/task-progress");
    source.onopen = () => setConnected(true);
    source.onerror = () => setConnected(false);
    source.onmessage = (message) => {
      const event = JSON.parse(message.data) as ProgressEvent;
      setLogs((current) => {
        if (event.type === "snapshot") return event.logs;
        const { runId } = event;
        if (event.type === "remove") {
          const next = { ...current };
          delete next[runId];
          return next;
        }
        if (event.type === "start") return { ...current, [runId]: { active: true, lines: current[runId]?.lines ?? [] } };
        const log = current[runId] ?? { active: true, lines: [] };
        if (event.type === "lines") return { ...current, [runId]: { ...log, lines: [...log.lines, ...event.lines].slice(-200) } };
        return { ...current, [runId]: { ...log, active: false } };
      });
    };
    return () => {
      source.close();
      setConnected(false);
    };
  }, [page]);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitting(true);
    setSubmission(null);
    try {
      const response = await fetch("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ objective, repository }),
      });
      if (!response.ok) throw new Error(await response.text());
      setObjective("");
      setSubmission({ message: "Task added." });
      await refresh();
    } catch (reason) {
      setSubmission({ message: reason instanceof Error ? reason.message : "Could not create task", error: true });
    } finally {
      setSubmitting(false);
    }
  }

  async function advance(runId: string, action: string) {
    setAccepting(runId);
    setActionError(null);
    try {
      const response = await fetch(`/api/tasks/${runId}/${action}`, { method: "POST" });
      if (!response.ok) throw new Error(await response.text());
      await refresh();
    } catch (reason) {
      setActionError({ runId, message: reason instanceof Error ? reason.message : "Could not update run" });
    } finally {
      setAccepting(null);
    }
  }

  return (
    <>
      <header className="site-header">
        <div className="header-inner">
          <div className="brand">
            <img src="/secret-agent.webp" alt="" width="36" height="36" />
            <span>007</span>
          </div>
          <nav className="app-nav" aria-label="App sections">
            <button type="button" aria-current={page === "tasks" ? "page" : undefined} onClick={() => setPage("tasks")}>Tasks</button>
            <button type="button" aria-current={page === "configuration" ? "page" : undefined} onClick={() => setPage("configuration")}>Configuration</button>
          </nav>
        </div>
      </header>

      <main>
        <div className="page-heading">
          <h1>{page === "tasks" ? "Tasks" : "Configuration"}</h1>
          {page === "tasks" && <p>Give an agent a task and follow its progress.</p>}
        </div>
        {page === "configuration" ? <Configuration /> : (
          <>
            <section className="panel new-task" aria-labelledby="new-task-heading">
              <h2 id="new-task-heading">New task</h2>
              <form onSubmit={submit}>
                <label>
                  Objective
                  <textarea
                    required
                    rows={3}
                    maxLength={2000}
                    readOnly={submitting}
                    value={objective}
                    onChange={(event) => {
                      setObjective(event.target.value);
                      setSubmission(null);
                    }}
                    placeholder="What should the agent do?"
                  />
                </label>
                <label>
                  Repository path
                  <input
                    required
                    readOnly={submitting}
                    value={repository}
                    onChange={(event) => {
                      setRepository(event.target.value);
                      setSubmission(null);
                    }}
                    placeholder="/path/to/repository"
                  />
                </label>
                <div className="form-actions">
                  <button disabled={submitting}>{submitting ? "Adding…" : "Add task"}</button>
                  {submission && (
                    <p className={submission.error ? "feedback error" : "feedback"} role={submission.error ? "alert" : "status"}>
                      {submission.message}
                    </p>
                  )}
                </div>
              </form>
            </section>

            <section className="task-section" aria-labelledby="recent-runs-heading">
              <div className="section-heading">
                <h2 id="recent-runs-heading">Recent runs</h2>
                {tasks && <span className="count">{tasks.length}</span>}
              </div>
              {loadError && <p className="list-state error" role="alert">Could not load recent runs. {loadError}</p>}
              {tasks === null && !loadError && <p className="list-state" role="status">Loading recent runs…</p>}
              {tasks?.length === 0 && !loadError && <p className="list-state empty">No runs yet. Add a task to get started.</p>}
              <div className="task-list">
                {tasks?.map((task) => {
                  const action = runActions[task.state];
                  const log = logs[task.run_id];
                  const working = accepting === task.run_id || log?.active;
                  return (
                    <article className="panel task" key={task.run_id}>
                      <div className="task-copy">
                        <h3>{task.objective}</h3>
                        <div className="task-meta">
                          <time dateTime={task.created_at}>{new Date(task.created_at).toLocaleString()}</time>
                          <code>{task.run_id}</code>
                        </div>
                      </div>
                      <div className="task-actions">
                        <span className={`status status-${task.state}`}>
                          {working ? "Working…" : (statusLabels[task.state] ?? task.state.replaceAll("_", " "))}
                        </span>
                        {action && (
                          <button
                            className="review-button"
                            disabled={accepting !== null || log?.active}
                            onClick={() => void advance(task.run_id, action.path)}
                          >
                            {action.label}
                          </button>
                        )}
                      </div>
                      {actionError?.runId === task.run_id && <p className="feedback error" role="alert">{actionError.message}</p>}
                      {(task.plan || task.review || log) && (
                        <div className="task-details">
                          {(task.plan || task.review) && <RunReview plan={task.plan} review={task.review} />}
                          {log && <AgentLog log={log} connected={connected} />}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </section>
          </>
        )}
      </main>
    </>
  );
}

const runActions: Record<string, { label: string; path: string } | undefined> = {
  pending: { label: "Accept", path: "accept" },
  awaiting_implementation_approval: { label: "Approve plan", path: "approve/implementation" },
  awaiting_approval: { label: "Approve completion", path: "approve/final_review" },
};

const statusLabels: Record<string, string | undefined> = {
  pending: "Pending",
  awaiting_implementation_approval: "Plan approval needed",
  awaiting_approval: "Final approval needed",
};

function RunReview({ plan, review }: Pick<Task, "plan" | "review">) {
  return (
    <details className="run-details">
      <summary>Review</summary>
      <div className="review-content">
        {plan && <section>
          <h4>Plan</h4>
          <p>{plan.summary}</p>
          {plan.steps.length > 0 && (
            <ol>
              {plan.steps.map((step, index) => (
                <li key={index}>
                  <strong>{step.change}</strong>
                  <div>Files: {step.files.map((file) => typeof file === "string" ? file : `${file.path} (${file.status})`).join(", ") || "None"}</div>
                  <div>Verify: {step.verification}</div>
                </li>
              ))}
            </ol>
          )}
          {([
            ["Assumptions", plan.assumptions],
            ["Open questions", plan.open_questions],
          ] as const).map(([title, notes]) => notes && notes.length > 0 && (
            <div key={title}>
              <h5>{title}</h5>
              <ul>{notes.map((note, index) => <li key={index}>{note}</li>)}</ul>
            </div>
          ))}
        </section>}
        {review && <section>
          <h4>Worktree diff</h4>
          {review.diff
            ? <pre tabIndex={0} aria-label="Worktree diff"><code>{review.diff}</code></pre>
            : <p>No changes in the worktree diff.</p>}
        </section>}
        {review?.checks.map((check) => (
          <section key={check.name}>
            <h4>{check.name} · {check.status}</h4>
            <p>{check.output}</p>
          </section>
        ))}
        {([
          ["Test coverage review", review?.test_review],
          ["Security review", review?.security_review],
          ["Correctness review", review?.correctness_review],
        ] as const).map(([title, output]) => output && (
          <section key={title}>
            <h4>{title}</h4>
            <p>{output}</p>
          </section>
        ))}
      </div>
    </details>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode><App /></React.StrictMode>,
);
