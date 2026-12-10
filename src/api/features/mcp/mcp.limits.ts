import { PHOTO_MAX_BYTES } from "@/api/features/core/principals/photos.service";
import config from "@/config";

// NOTE: THE body-size bound of an MCP request, read by every check that reads the body: the batch
// guard in `mcp.controller.ts` and the transport in `mcp.server.ts`. Two bounds let a batch padded
// past the smaller one skip the guard and run whole (Codex r4 on #234), so nothing else may name the
// SDK's own default body-size constant (tests/api/features/mcp/mcp.limits.test.ts).
//
// The SDK reads at most 4 MiB of a request by default, and `attachment_upload` carries a file
// as base64 inside the call (fazer-ai/projects#210): its 5 MB limit is about 6.7 MB of text. The bound
// is twice that plus room for the envelope, so a call somewhat over the limit still reaches the tool
// and is refused with the pointer to `attachment_upload_begin` instead of a bare 413 from the
// transport. A project's icon (fazer-ai/projects#441) travels the same way, up to the photo limit, with
// or without a bucket (without one it lives in the database), so the bound covers it in both cases.
const SDK_DEFAULT_MAX_BODY = 4 * 1024 * 1024;

const boundFor = (bytes: number) =>
  Math.ceil((bytes * 4) / 3) * 2 + 1024 * 1024;

export function mcpMaxRequestBodySize(): number {
  const inline = config.attachments?.inlineMaxBytes ?? 0;
  return Math.max(
    SDK_DEFAULT_MAX_BODY,
    boundFor(PHOTO_MAX_BYTES),
    inline > 0 ? boundFor(inline) : 0,
  );
}
