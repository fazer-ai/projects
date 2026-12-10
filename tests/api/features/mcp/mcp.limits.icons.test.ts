import { afterEach, expect, test } from "bun:test";
import { PHOTO_MAX_BYTES } from "@/api/features/core/principals/photos.service";
import { mcpMaxRequestBodySize } from "@/api/features/mcp/mcp.limits";
import config from "@/config";

// NOTE: fazer-ai/projects#441 (Codex r1 on #452). A project's icon travels inside `project_update` as
// base64 up to the photo limit, with or without a bucket, so the transport reads that much either way.

const original = config.attachments;
afterEach(() => {
  config.attachments = original;
});

test("the MCP reads a 5 MB icon in base64 even with no attachments bucket", () => {
  config.attachments = null;
  expect(mcpMaxRequestBodySize()).toBeGreaterThan(
    Math.ceil((PHOTO_MAX_BYTES * 4) / 3) + 64 * 1024,
  );
});
