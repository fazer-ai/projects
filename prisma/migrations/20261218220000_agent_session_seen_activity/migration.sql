-- fazer-ai/projects#1238: how far a session had read, for agent_session_news. Additive and nullable.
ALTER TABLE "agent_sessions" ADD COLUMN "seen_activity_id" BIGINT;
