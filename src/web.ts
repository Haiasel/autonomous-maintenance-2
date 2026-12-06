import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { extname, resolve, sep } from "node:path";

import { acceptTask, approveTask, createTask, listTasks, withPostgres } from "./postgres.js";

export async function startWebServer(dsn: string): Promise<void> {
  const server = createServer(async (request, response) => {
    try {
      if (request.method === "GET" && request.url === "/api/tasks") {
        const tasks = await withPostgres(dsn, listTasks);
        response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify(tasks));
        return;
      }
      if (request.method === "POST" && request.url === "/api/tasks") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
          chunks.push(Buffer.from(chunk));
          if (Buffer.concat(chunks).length > 16_384) throw new Error("Form submission is too large");
        }
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          objective?: string; repository?: string;
        };
        const objective = payload.objective?.trim() ?? "";
        const repository = payload.repository?.trim() ?? "";
        if (!objective || !repository) {
          response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
          response.end("Enter a task and repository path.");
          return;
        }
        await withPostgres(dsn, (sql) => createTask(sql, objective, repository));
        response.writeHead(201, { "content-type": "application/json" });
        response.end("{}");
        return;
      }
      const acceptMatch = /^\/api\/tasks\/([0-9a-f-]{36})\/accept$/i.exec(request.url ?? "");
      if (request.method === "POST" && acceptMatch) {
        await withPostgres(dsn, (sql) => acceptTask(sql, acceptMatch[1]));
        response.writeHead(204);
        response.end();
        return;
      }
      const approvalMatch = /^\/api\/tasks\/([0-9a-f-]{36})\/approve\/(implementation|final_review)$/i.exec(request.url ?? "");
      if (request.method === "POST" && approvalMatch) {
        await withPostgres(dsn, (sql) => approveTask(sql, approvalMatch[1], approvalMatch[2] as "implementation" | "final_review"));
        response.writeHead(204);
        response.end();
        return;
      }
      if (request.method !== "GET") {
        response.writeHead(404);
        response.end("Page not found");
        return;
      }
      const assetRoot = resolve("client/dist");
      const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
      const path = resolve(assetRoot, pathname === "/" ? "index.html" : `.${pathname}`);
      if (path !== assetRoot && !path.startsWith(`${assetRoot}${sep}`)) {
        response.writeHead(404);
        response.end("Page not found");
        return;
      }
      const content = await readFile(path);
      const contentType = extname(path) === ".js" ? "text/javascript; charset=utf-8"
        : extname(path) === ".css" ? "text/css; charset=utf-8"
        : extname(path) === ".html" ? "text/html; charset=utf-8"
        : "application/octet-stream";
      response.writeHead(200, { "content-type": contentType });
      response.end(content);
    } catch (error) {
      response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      response.end(error instanceof Error ? error.message : "Request failed");
    }
  });
  const port = Number(process.env.PORT ?? 3000);
  server.listen(port, "127.0.0.1", () => {
    const address = server.address() as AddressInfo;
    console.log(`Maintenance tasks available at http://127.0.0.1:${address.port}`);
  });
  server.on("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
