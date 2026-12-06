import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";

type Task = {
  run_id: string;
  objective: string;
  state: string;
  created_at: string;
  plan: { summary: string; steps: { change: string; files: string[]; verification: string }[] } | null;
  simulation: { diff: string; checks: { name: string; status: string; output: string }[] };
  review: { diff: string; digest: string; checks: { name: string; status: string; output: string }[] } | null;
};

function App() {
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
        <div className="eyebrow">AUTONOMOUS MAINTENANCE</div>
        <h1>Tasks</h1>
        <p>Queue a maintenance run and follow its progress.</p>
      </header>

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
                    disabled={accepting !== null}
                    onClick={() => void (task.state === "pending"
                      ? accept(task.run_id)
                      : approve(task.run_id, task.state === "awaiting_implementation_approval" ? "implementation" : "final_review"))}
                  >
                    {accepting === task.run_id ? "Working…" : task.state === "pending" ? "Accept"
                      : task.state === "awaiting_implementation_approval" ? "Approve plan" : "Approve completion"}
                  </button>
                )}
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
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode><App /></React.StrictMode>,
);
