import { describe, expect, test } from "bun:test";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";

await setupPrismaMock();
const app = (await import("@/app")).default;

// NOTE: fazer-ai/projects#208. The directive builder is tested on its own in lib/csp.test.ts; this
// proves the header the real app sends (Report-Only outside production) lets an avatar hotlinked
// from Google's picture host load.
describe("the CSP header the app sends", () => {
  test("img-src names Google's picture host", async () => {
    const res = await app.handle(new Request("http://localhost/api/health"));
    const header =
      res.headers.get("content-security-policy") ??
      res.headers.get("content-security-policy-report-only");
    expect(header).not.toBeNull();
    const imgSrc = header
      ?.split(";")
      .map((directive) => directive.trim())
      .find((directive) => directive.startsWith("img-src "));
    expect(imgSrc?.split(/\s+/)).toEqual(
      expect.arrayContaining([
        "https://lh3.googleusercontent.com",
        "https://lh6.googleusercontent.com",
      ]),
    );
  });

  // NOTE: FRAME_ANCESTORS is unset in tests, so the real app keeps the frame to its own origin.
  test("without FRAME_ANCESTORS only the app's own origin may frame it, and X-Frame-Options stays", async () => {
    const res = await app.handle(new Request("http://localhost/api/health"));
    const header =
      res.headers.get("content-security-policy") ??
      res.headers.get("content-security-policy-report-only");
    const frameAncestors = header
      ?.split(";")
      .map((directive) => directive.trim())
      .find((directive) => directive.startsWith("frame-ancestors"));
    expect(frameAncestors).toBe("frame-ancestors 'self'");
    expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  });
});
