-- fazer-ai/projects#1372: the person turned on the instance operator's tools on the consent screen, on
-- top of admin. Every grant and approval from before has it off, so none of them gains the tools.
ALTER TABLE "mcp_oauth_authorization_codes" ADD COLUMN "instance_operator" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "mcp_oauth_access_tokens" ADD COLUMN "instance_operator" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "mcp_oauth_refresh_tokens" ADD COLUMN "instance_operator" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "mcp_oauth_client_approvals" ADD COLUMN "instance_operator" BOOLEAN NOT NULL DEFAULT false;
