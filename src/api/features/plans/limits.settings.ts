import {
  AGENTS_PER_PERSON_DEFAULT,
  parseAgentsPerPerson,
} from "@/shared/agent-limit";

// The limits an installation configures for itself (fazer-ai/projects#694, docs/saas.md, sections 3.1,
// 3.3 and 3.5), read by `entitlementsOf` when there are no plans: every self-hosted edition, and the
// master with `PLANS_ENABLED` off. Instance-wide, set by whoever runs the server, like
// `ATTACHMENTS_MAX_BYTES`.

export interface LimitsConfig {
  // NOTE: live (not deactivated) agents one person may own, the default agent included. A safety
  // limit on every plan and edition, not a plan's.
  agentsPerPerson: number;
  // NOTE: the bytes of one organization's attachments still in the bucket; null is no ceiling.
  orgStorageBytes: bigint | null;
  // NOTE: fazer-ai/projects#804 (docs/saas.md, section 4). Requests per minute the API keys and OAuth
  // tokens of ONE PERSON's agents may make in one organization, all of them together; null is no
  // budget, and then nothing is counted at all. Not `USER_RATE_LIMIT_PER_MIN`, which meters a
  // person's browser sessions and never an agent.
  agentRequestsPerMinPerPerson: number | null;
}

export const LIMIT_DEFAULTS = {
  agentsPerPerson: AGENTS_PER_PERSON_DEFAULT,
} as const;

// NOTE: a budget below one request a minute refuses everything, so zero is refused at boot like a
// typo; the ceiling keeps the sliding window's arithmetic in exact integers.
const AGENT_REQUESTS_PER_MIN_PER_PERSON_MAX = 1_000_000;

function parseAgentRequestsPerMinPerPerson(
  raw: string | undefined,
): number | null {
  const value = (raw ?? "").trim();
  if (value === "") return null;
  if (
    !/^[1-9][0-9]*$/.test(value) ||
    Number(value) > AGENT_REQUESTS_PER_MIN_PER_PERSON_MAX
  ) {
    throw new Error(
      `AGENT_REQUESTS_PER_MIN_PER_PERSON must be a whole number of requests per minute between 1 and ${AGENT_REQUESTS_PER_MIN_PER_PERSON_MAX}, or empty for no budget, got "${raw}".`,
    );
  }
  return Number(value);
}

export function parseLimitsConfig(env: {
  AGENTS_PER_PERSON_MAX?: string;
  ATTACHMENTS_ORG_MAX_BYTES?: string;
  AGENT_REQUESTS_PER_MIN_PER_PERSON?: string;
}): LimitsConfig {
  const agentsPerPerson = parseAgentsPerPerson(env.AGENTS_PER_PERSON_MAX);
  const agentRequestsPerMinPerPerson = parseAgentRequestsPerMinPerPerson(
    env.AGENT_REQUESTS_PER_MIN_PER_PERSON,
  );
  const raw = (env.ATTACHMENTS_ORG_MAX_BYTES ?? "").trim();
  if (raw === "")
    return {
      agentsPerPerson,
      orgStorageBytes: null,
      agentRequestsPerMinPerPerson,
    };
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new Error(
      `ATTACHMENTS_ORG_MAX_BYTES must be a positive whole number of bytes, or empty for no ceiling, got "${raw}".`,
    );
  }
  return {
    agentsPerPerson,
    orgStorageBytes: BigInt(raw),
    agentRequestsPerMinPerPerson,
  };
}
