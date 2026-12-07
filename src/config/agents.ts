export const harnesses = ["codex", "claude"] as const;
export type Harness = typeof harnesses[number];
export const defaultHarness: Harness = "codex";

export const optionalAgents = ["tester", "security", "reviewer", "test_coverage"] as const;
export type OptionalAgent = typeof optionalAgents[number];
