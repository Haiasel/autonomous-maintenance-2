import type { Sql } from "../database/postgres.js";
import { defaultHarness, optionalAgents, type Harness, type OptionalAgent } from "./agents.js";

export async function getConfiguration(sql: Sql): Promise<{ agents: OptionalAgent[]; harness: Harness }> {
  const [configuration] = await sql<{ agents: OptionalAgent[]; harness: Harness }[]>`
    SELECT optional_agents AS agents, harness FROM maintenance_configuration WHERE singleton
  `;
  return configuration ?? { agents: [...optionalAgents], harness: defaultHarness };
}

export async function setConfiguration(sql: Sql, agents: OptionalAgent[], harness?: Harness): Promise<void> {
  await sql`
    INSERT INTO maintenance_configuration (singleton, optional_agents, harness)
    VALUES (true, ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(agents)}::text::jsonb)),
      ${harness ?? defaultHarness})
    ON CONFLICT (singleton) DO UPDATE SET
      optional_agents = EXCLUDED.optional_agents,
      harness = COALESCE(${harness ?? null}::text, maintenance_configuration.harness)
  `;
}
