import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { Readable } from "node:stream";

import type { Harness } from "../config/agents.js";

const maxRecordLength = 2_000_000;

function readLines(stream: Readable, consume: (line: string) => void): void {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let oversized = false;
  function read(chunk: string) {
    const lines = chunk.split("\n");
    for (const [index, line] of lines.entries()) {
      if (!oversized && pending.length + line.length <= maxRecordLength) pending += line;
      else oversized = true;
      if (index === lines.length - 1) break;
      consume(oversized ? "" : pending.replace(/\r$/, ""));
      oversized = false;
      pending = "";
    }
  }
  stream.on("data", (chunk: Buffer) => read(decoder.write(chunk)));
  stream.on("end", () => {
    read(decoder.end());
    if (pending || oversized) consume(oversized ? "" : pending);
  });
}

export function runHarness(
  harness: Harness,
  cwd: string,
  prompt: string,
  report: (text: string) => void,
  writable = false,
): Promise<string> {
  const claudeTools = writable ? "Read,Glob,Grep,Edit,Write" : "Read,Glob,Grep";
  const args = harness === "codex"
    ? ["exec", "--json", "--ignore-user-config", "--ephemeral", `--sandbox=${writable ? "workspace-write" : "read-only"}`, "-"]
    : ["--print", "--output-format", "stream-json", "--verbose", "--restricted", "--no-session-persistence",
       "--permission-mode", "dontAsk", "--tools", claudeTools, "--allowedTools", claudeTools, "--disallowedTools", "mcp__*"];
  const env = { ...process.env };
  delete env.AUTOMAINTAINER_DSN;

  return new Promise((resolve, reject) => {
    const child = spawn(harness, args, { cwd, env, timeout: 600_000 });
    let result: string | undefined;
    let failure: string | undefined;
    readLines(child.stderr, (line) => {
      if (line) report(line);
    });
    readLines(child.stdout, (line) => {
      if (!line) return;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (!event || typeof event !== "object") return;

      if (harness === "codex") {
        const item = event.item;
        if (event.type === "item.completed" && item?.type === "agent_message" && typeof item.text === "string") {
          result = item.text;
          report(item.text);
        }
        if (event.type === "item.started" && item?.type === "command_execution") report(`Running ${item.command}`);
        if (event.type === "item.completed" && item?.type === "command_execution") {
          report(`Command exited with code ${item.exit_code}`);
          if (typeof item.aggregated_output === "string" && item.aggregated_output) report(item.aggregated_output);
        }
        if (event.type === "item.completed" && item?.type === "file_change") {
          report("Updated files in the worktree.");
        }
        if (event.type === "turn.failed") failure = event.error?.message ?? "Codex turn failed.";
        if (event.type === "error" && typeof event.message === "string") report(event.message);
      } else {
        if (event.type === "assistant" && Array.isArray(event.message?.content)) {
          for (const block of event.message.content) {
            if (block?.type === "text" && typeof block.text === "string") report(block.text);
            if (block?.type === "tool_use") report(`Using ${block.name}`);
          }
        }
        if (event.type === "result") {
          if (event.is_error) failure = event.result ?? "Claude Code session failed.";
          else if (typeof event.result === "string") result = event.result;
        }
      }
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      reject(error.code === "ENOENT"
        ? new Error(`The selected harness (${harness}) is not installed or is missing from the server PATH.`)
        : error);
    });
    child.on("close", (code, signal) => {
      if (failure) reject(new Error(failure));
      else if (code !== 0) reject(new Error(`${harness} exited with ${signal ?? `code ${code}`}. See the agent log for details.`));
      else if (result === undefined) reject(new Error(`${harness} did not return a final response. See the agent log for details.`));
      else resolve(result);
    });
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.stdin.end(prompt);
  });
}
