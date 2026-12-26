-- fazer-ai/projects#1345. The organization's rules for agents, sent with the MCP server's instructions,
-- and who changed them last and when. Null while nobody has written any.
-- The author has no foreign key on purpose: "users" already references this table, and a key back
-- would close a cycle.
ALTER TABLE "organizations" ADD COLUMN "agent_instructions" TEXT;
ALTER TABLE "organizations" ADD COLUMN "agent_instructions_updated_at" TIMESTAMPTZ(3);
ALTER TABLE "organizations" ADD COLUMN "agent_instructions_updated_by_id" BIGINT;
