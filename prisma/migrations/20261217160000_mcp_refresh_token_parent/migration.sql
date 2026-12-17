-- fazer-ai/projects#1214: each refresh token names the one it replaced. Additive and nullable, so
-- the version still running reads and writes the table unchanged during the swap.
ALTER TABLE "mcp_oauth_refresh_tokens" ADD COLUMN "parent_id" BIGINT;

CREATE UNIQUE INDEX "mcp_oauth_refresh_tokens_parent_id_key" ON "mcp_oauth_refresh_tokens"("parent_id");

ALTER TABLE "mcp_oauth_refresh_tokens" ADD CONSTRAINT "mcp_oauth_refresh_tokens_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "mcp_oauth_refresh_tokens"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- docs/organizations.md, section 3.2: a nullable reference cleared by SET NULL keeps its simple key
-- and gets the row-organization trigger, so a link across organizations cannot be stored.
CREATE TRIGGER mcp_oauth_refresh_tokens_ref_org BEFORE INSERT OR UPDATE OF org_id, parent_id ON mcp_oauth_refresh_tokens FOR EACH ROW EXECUTE FUNCTION assert_row_org('parent_id', 'mcp_oauth_refresh_tokens');
