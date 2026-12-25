import { describe, expect, test } from "bun:test";
import Elysia from "elysia";
import { helmet } from "elysia-helmet";
import { buildCspDirectives } from "@/api/lib/csp";
import { parseFrameAncestors } from "@/api/lib/frame-ancestors";
import { securityHeaderOptions } from "@/api/lib/security-headers";

const COLLAB = "https://collab.fazer.ai";
const OTHER = "https://evil.example.com";

const baseOpts = {
  inlineScriptHashes: [] as string[],
  googleOAuthEnabled: false,
  isDev: false,
};

// NOTE: the headers a real helmet sends with the app's options, enforced as in production.
async function headersFor(frameAncestors: string[]): Promise<Headers> {
  const app = new Elysia()
    .use(
      helmet(
        securityHeaderOptions({
          directives: buildCspDirectives({ ...baseOpts, frameAncestors }),
          reportOnly: false,
          googleOAuthEnabled: false,
          frameAncestors,
        }),
      ),
    )
    .get("/", () => "ok");
  const res = await app.handle(new Request("http://localhost/"));
  return res.headers;
}

function frameAncestorsOf(headers: Headers): string[] | undefined {
  return headers
    .get("content-security-policy")
    ?.split(";")
    .map((directive) => directive.trim())
    .find((directive) => directive.startsWith("frame-ancestors"))
    ?.split(/\s+/)
    .slice(1);
}

describe("parseFrameAncestors", () => {
  test("unset or empty is no origin at all", () => {
    expect(parseFrameAncestors(undefined)).toEqual([]);
    expect(parseFrameAncestors("")).toEqual([]);
    expect(parseFrameAncestors(" , ")).toEqual([]);
  });

  test("takes a comma-separated list of origins, trimmed, a trailing slash dropped, each once", () => {
    expect(
      parseFrameAncestors(
        ` ${COLLAB}/ , http://localhost:3100,${COLLAB}, https://collab.fazer.ai:8443`,
      ),
    ).toEqual([
      COLLAB,
      "http://localhost:3100",
      "https://collab.fazer.ai:8443",
    ]);
    expect(parseFrameAncestors("HTTPS://Collab.Fazer.AI")).toEqual([COLLAB]);
  });

  test("refuses anything that is not a bare origin, so the directive can never widen or break", () => {
    for (const bad of [
      "*",
      "https://*.fazer.ai",
      "https:",
      "'self'",
      "'none'",
      "collab.fazer.ai",
      "https://collab.fazer.ai/painel",
      "https://collab.fazer.ai?x=1",
      "https://collab.fazer.ai; script-src *",
      "javascript:alert(1)",
      "data:text/html,x",
      "ftp://collab.fazer.ai",
    ]) {
      expect(() => parseFrameAncestors(bad)).toThrow(/FRAME_ANCESTORS/);
      expect(() => parseFrameAncestors(`${COLLAB},${bad}`)).toThrow(
        /FRAME_ANCESTORS/,
      );
    }
  });
});

describe("frame-ancestors in the CSP", () => {
  test("without the env, only the app's own origin may frame it", () => {
    expect(buildCspDirectives(baseOpts).frameAncestors).toEqual(["'self'"]);
    expect(
      buildCspDirectives({ ...baseOpts, frameAncestors: [] }).frameAncestors,
    ).toEqual(["'self'"]);
  });

  test("with the env, 'self' plus exactly the listed origins, in no other directive", () => {
    const d = buildCspDirectives({ ...baseOpts, frameAncestors: [COLLAB] });
    expect(d.frameAncestors).toEqual(["'self'", COLLAB]);
    for (const [name, sources] of Object.entries(d)) {
      if (name !== "frameAncestors") expect(sources).not.toContain(COLLAB);
    }
  });
});

describe("the headers helmet sends", () => {
  test("without the env: frame-ancestors 'self' and X-Frame-Options SAMEORIGIN, as before", async () => {
    const headers = await headersFor([]);
    expect(frameAncestorsOf(headers)).toEqual(["'self'"]);
    expect(headers.get("x-frame-options")).toBe("SAMEORIGIN");
  });

  // NOTE: fazer-ai/projects#837.
  test("Cross-Origin-Resource-Policy is cross-origin, with the env and without it", async () => {
    for (const ancestors of [[], [COLLAB]]) {
      const headers = await headersFor(ancestors);
      expect(headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    }
  });

  test("with the env: the listed origin is allowed, no X-Frame-Options, and an origin outside the list never appears", async () => {
    const headers = await headersFor([COLLAB]);
    expect(frameAncestorsOf(headers)).toEqual(["'self'", COLLAB]);
    expect(headers.get("x-frame-options")).toBeNull();
    const csp = headers.get("content-security-policy") ?? "";
    expect(csp).not.toContain(OTHER);
    expect(csp).not.toContain("*");
    expect(csp.match(/frame-ancestors/g)).toHaveLength(1);
  });
});
