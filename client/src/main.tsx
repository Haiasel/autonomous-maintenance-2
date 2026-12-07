import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";

type Task = {
  run_id: string;
  objective: string;
  state: string;
  created_at: string;
  plan: { summary: string; steps: { change: string; files: string[]; verification: string }[] } | null;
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
    <section className="configuration">
      <h2>Workflow settings</h2>
      <p>Your selection applies when a task starts planning. Planning and implementation are required.</p>
      {agents === null ? (!error && <p role="status">Loading configuration…</p>) : (
        <form onSubmit={save}>
          <label>
            Harness
            <select value={harness} disabled={saving} onChange={(event) => {
              setHarness(event.target.value === "claude" ? "claude" : "codex");
              setSaved(false);
            }}>
              <option value="codex">Codex</option>
              <option value="claude">Claude Code</option>
            </select>
          </label>
          {harness === "claude" && <p>Claude Code requires the Claude CLI on the server. It uses file tools, so shell-based tests and builds are skipped.</p>}
          <fieldset disabled={saving}>
            <legend>Optional agents</legend>
            {optionalAgents.map(([id, label]) => (
              <label key={id}>
                <input type="checkbox" checked={agents.includes(id)} onChange={(event) => {
                  setAgents(event.target.checked ? [...agents, id] : agents.filter((agent) => agent !== id));
                  setSaved(false);
                }} />
                {label}
              </label>
            ))}
          </fieldset>
          <button disabled={saving}>{saving ? "Saving…" : "Save configuration"}</button>
        </form>
      )}
      {saved && <p role="status">Configuration saved.</p>}
      {error && <p className="error" role="alert">{error}</p>}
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
  const [tasks, setTasks] = useState<Task[]>([]);
  const [objective, setObjective] = useState("");
  const [repository, setRepository] = useState(".");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [accepting, setAccepting] = useState<string | null>(null);

  async function refresh() {
    try {
      const response = await fetch("/api/tasks");
      if (!response.ok) throw new Error(await response.text());
      setTasks(await response.json() as Task[]);
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not load tasks");
    }
  }

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => window.clearInterval(timer);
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
    setError("");
    try {
      const response = await fetch("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ objective, repository }),
      });
      if (!response.ok) throw new Error(await response.text());
      setObjective("");
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not create task");
    } finally {
      setSubmitting(false);
    }
  }

  async function accept(runId: string) {
    setAccepting(runId);
    setError("");
    try {
      const response = await fetch(`/api/tasks/${runId}/accept`, { method: "POST" });
      if (!response.ok) throw new Error(await response.text());
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not accept task");
    } finally {
      setAccepting(null);
    }
  }

  async function approve(runId: string, gate: "implementation" | "final_review") {
    setAccepting(runId);
    setError("");
    try {
      const response = await fetch(`/api/tasks/${runId}/approve/${gate}`, { method: "POST" });
      if (!response.ok) throw new Error(await response.text());
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not approve task");
    } finally {
      setAccepting(null);
    }
  }

  return (
    <main>
      <header>
        <div className="brand">
          <img src="/secret-agent.webp" alt="" width="48" height="48" />
          <span className="eyebrow">AUTONOMOUS MAINTENANCE</span>
        </div>
        <nav className="app-nav" aria-label="App sections">
          <button type="button" aria-current={page === "tasks" ? "page" : undefined} onClick={() => setPage("tasks")}>Tasks</button>
          <button type="button" aria-current={page === "configuration" ? "page" : undefined} onClick={() => setPage("configuration")}>Configuration</button>
        </nav>
        <h1>{page === "tasks" ? "Tasks" : "Configuration"}</h1>
        {page === "tasks" && <p>Queue a maintenance run and follow its progress.</p>}
      </header>

      {page === "configuration" ? <Configuration /> : <>
      <section className="new-task">
        <h2>New task</h2>
        <form onSubmit={submit}>
          <label>
            Objective
            <input
              required
              maxLength={2000}
              value={objective}
              onChange={(event) => setObjective(event.target.value)}
              placeholder="What should the maintenance run do?"
            />
          </label>
          <label>
            Repository path
            <input
              required
              value={repository}
              onChange={(event) => setRepository(event.target.value)}
              placeholder="/path/to/repository"
            />
          </label>
          <button disabled={submitting}>{submitting ? "Adding…" : "Add task"}</button>
        </form>
        {error && <p className="error" role="alert">{error}</p>}
      </section>

      <section className="task-section">
        <div className="section-heading">
          <h2>Recent runs</h2>
          <span>{tasks.length}</span>
        </div>
        {tasks.length ? (
          <div className="task-list">
            {tasks.map((task) => (
              <article className="task" key={task.run_id}>
                <div className="task-copy">
                  <h3>{task.objective}</h3>
                  <code>{task.run_id}</code>
                </div>
                <time dateTime={task.created_at}>
                  {new Date(task.created_at).toLocaleString()}
                </time>
                <span className={`status status-${task.state}`}>
                  {task.state.replaceAll("_", " ")}
                </span>
                {(task.state === "pending" || task.state === "awaiting_implementation_approval" || task.state === "awaiting_approval") && (
                  <button
                    disabled={accepting !== null || logs[task.run_id]?.active}
                    onClick={() => void (task.state === "pending"
                      ? accept(task.run_id)
                      : approve(task.run_id, task.state === "awaiting_implementation_approval" ? "implementation" : "final_review"))}
                  >
                    {accepting === task.run_id || logs[task.run_id]?.active ? "Working…" : task.state === "pending" ? "Accept"
                      : task.state === "awaiting_implementation_approval" ? "Approve plan" : "Approve completion"}
                  </button>
                )}
                {logs[task.run_id] && <AgentLog log={logs[task.run_id]} connected={connected} />}
                {(task.state === "awaiting_implementation_approval" || task.state === "awaiting_approval") && (
                  <details className="run-details">
                    <summary>Review</summary>
                    {task.plan && <p><strong>Plan</strong> {task.plan.summary}</p>}
                    {task.plan?.steps.map((step, index) => (
                      <p key={index}>{step.change} Files: {step.files.join(", ") || "None"}. Verify: {step.verification}</p>
                    ))}
                    {task.state === "awaiting_approval" && <>
                      <p><strong>Worktree diff</strong><pre>{task.review?.diff}</pre></p>
                      {task.review?.checks.map((check) => <p key={check.name}>{check.name}: {check.status}. {check.output}</p>)}
                      {task.review?.test_review && <section>
                        <h4>Test coverage review</h4>
                        <p style={{ whiteSpace: "pre-wrap" }}>{task.review.test_review}</p>
                      </section>}
                      {task.review?.security_review && <section>
                        <h4>Security review</h4>
                        <p style={{ whiteSpace: "pre-wrap" }}>{task.review.security_review}</p>
                      </section>}
                      {task.review?.correctness_review && <section>
                        <h4>Correctness review</h4>
                        <p style={{ whiteSpace: "pre-wrap" }}>{task.review.correctness_review}</p>
                      </section>}
                    </>}
                  </details>
                )}
              </article>
            ))}
          </div>
        ) : (
          <div className="empty">No tasks yet. Add one above to get started.</div>
        )}
      </section>
      </>}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode><App /></React.StrictMode>,
);
