import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";

type Task = {
  run_id: string;
  objective: string;
  state: string;
  created_at: string;
};

function App() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [objective, setObjective] = useState("");
  const [repository, setRepository] = useState(".");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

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
