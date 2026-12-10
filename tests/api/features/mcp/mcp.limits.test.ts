import { describe, expect, test } from "bun:test";
import { Glob } from "bun";

// NOTE: Every check that reads the body of an MCP request reads it up to ONE bound,
// `mcpMaxRequestBodySize` (src/api/features/mcp/mcp.limits.ts). A second bound is how a batch padded
// past the SDK's default skipped the batch guard while the transport still read it whole (Codex r4
// on #234), so the SDK's own constant may not be named anywhere in the app.
describe("the MCP body-size bound", () => {
  test("no file under src/ names the SDK's DEFAULT_MAX_REQUEST_BODY_SIZE", async () => {
    const offenders: string[] = [];
    for await (const path of new Glob("src/**/*.{ts,tsx}").scan(".")) {
      if (
        (await Bun.file(path).text()).includes("DEFAULT_MAX_REQUEST_BODY_SIZE")
      ) {
        offenders.push(path);
      }
    }
    expect(offenders).toEqual([]);
  });
});
