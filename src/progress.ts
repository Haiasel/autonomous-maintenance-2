import type { ServerResponse } from "node:http";

type RunLog = { active: boolean; lines: string[] };

export class TaskProgress {
  private readonly logs = new Map<string, RunLog>();
  private readonly clients = new Set<ServerResponse>();

  connect(response: ServerResponse): void {
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    });
    response.flushHeaders();
    this.clients.add(response);
    response.on("close", () => {
      this.clients.delete(response);
      clearInterval(heartbeat);
    });
    const heartbeat = setInterval(() => this.write(response, ": keepalive\n\n"), 15_000);
    response.write(`data: ${JSON.stringify({ type: "snapshot", logs: Object.fromEntries(this.logs) })}\n\n`);
  }

  async track(runId: string, operation: (report: (text: string) => void) => Promise<void>): Promise<void> {
    if (this.logs.get(runId)?.active) throw new Error("An agent is already working on this task");
    const log: RunLog = { active: true, lines: this.logs.get(runId)?.lines ?? [] };
    this.logs.delete(runId);
    this.logs.set(runId, log);
    this.publish({ type: "start", runId });
    const report = (text: string) => {
      const lines = text.split(/\r?\n/).slice(-200).map((line) => line.length > 2000 ? line.slice(0, 1999) + "…" : line);
      log.lines = [...log.lines, ...lines].slice(-200);
      this.publish({ type: "lines", runId, lines });
    };
    report("Starting agent workflow…");
    try {
      await operation(report);
      report("Agent workflow finished.");
    } catch (error) {
      report(error instanceof Error ? `Agent workflow failed: ${error.message}` : "Agent workflow failed.");
      throw error;
    } finally {
      log.active = false;
      this.publish({ type: "finish", runId });
      const inactive = [...this.logs].filter(([, entry]) => !entry.active);
      for (const [id] of inactive.slice(0, Math.max(0, inactive.length - 16))) {
        this.logs.delete(id);
        this.publish({ type: "remove", runId: id });
      }
    }
  }

  private publish(event: object): void {
    const data = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of this.clients) this.write(client, data);
  }

  private write(client: ServerResponse, data: string): void {
    if (client.destroyed) return;
    if (client.writableLength > 512_000) {
      // A reconnect gets the current window without building a queue of missed events.
      this.clients.delete(client);
      client.destroy();
      return;
    }
    client.write(data);
  }
}
