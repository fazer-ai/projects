/// <reference lib="dom" />

import { expect, test } from "bun:test";
import { createRoutesFromChildren, type RouteObject } from "react-router";
import { isStaticAssetPath } from "@/api/lib/static-cache";
import { appRoutes, rootRoutes } from "@/client/routes";
import {
  organizationSlugOfPath,
  organizationSlugProblem,
  RESERVED_ORGANIZATION_SLUGS,
} from "@/shared/organization-slugs";

// NOTE: fazer-ai/projects#649 (docs/organizations.md, section 10). The page reads its organization from
// the first segment of its address, so a first segment the app registers itself can never be an
// organization's slug: this fails naming any route whose first segment is missing from the reserved
// list, which a slug would otherwise shadow.

function firstSegments(routes: RouteObject[]): string[] {
  return routes.flatMap((route) => {
    const first = route.path?.replace(/^\//, "").split("/")[0] ?? "";
    const own = first && !first.startsWith(":") && first !== "*" ? [first] : [];
    // NOTE: a child path is relative to its parent, so only the top level names a first segment.
    return own;
  });
}

test("every first segment the app registers is reserved, so no slug shadows a route", () => {
  const segments = new Set([
    ...firstSegments(createRoutesFromChildren(appRoutes)),
    ...firstSegments(createRoutesFromChildren(rootRoutes)),
  ]);
  expect(segments.size).toBeGreaterThan(5);
  const missing = [...segments].filter(
    (segment) => !RESERVED_ORGANIZATION_SLUGS.includes(segment),
  );
  expect(missing).toEqual([]);
});

test("a slug is the first segment of an address when it can be one and is not the app's", () => {
  expect(organizationSlugOfPath("/acme/t/12")).toBe("acme");
  expect(organizationSlugOfPath("/ACME/")).toBe("acme");
  // NOTE: fazer-ai/projects#1034 (Codex r2 on #1058): the server's /git/plugins.git leaves the slug
  // `git` an organization's, read as one by the page.
  expect(organizationSlugOfPath("/git/t/12")).toBe("git");
  expect(organizationSlugOfPath("/t/12")).toBeNull();
  expect(organizationSlugOfPath("/login")).toBeNull();
  expect(organizationSlugOfPath("/")).toBeNull();
  expect(organizationSlugOfPath("/%E0%A4%A")).toBeNull();
  expect(organizationSlugProblem("a")).toBe("format");
  expect(organizationSlugProblem("-acme")).toBe("format");
  expect(organizationSlugProblem("minhas")).toBe("reserved");
  expect(organizationSlugProblem("fazer-ai")).toBeNull();
});

// NOTE: fazer-ai/projects#854. A slug is only lowercase letters, digits and single hyphens: a dot, an
// underscore and a hyphen at either end or next to another are a format problem.
test("a new slug is letters, digits and single hyphens, 2 to 32 of them", () => {
  for (const bad of [
    "fazer.ai",
    "fazer_ai",
    "-acme",
    "acme-",
    "a--b",
    "a",
    "acme.json",
    "x".repeat(33),
  ])
    expect(`${bad}: ${organizationSlugProblem(bad)}`).toBe(`${bad}: format`);
  for (const good of ["fazer-ai", "a1", "acme-json", "x".repeat(32), "a-b-c"])
    expect(`${good}: ${organizationSlugProblem(good)}`).toBe(`${good}: null`);
});

// NOTE: an organization renamed out of the old format keeps its old slug as an alias, so an address on
// it still names an organization; one that ends like a file the static root serves never does, since
// that home would answer a missing-file 404 (Codex r1 on #771).
test("an address on an old slug still names an organization, never one that ends like a file", () => {
  expect(organizationSlugOfPath("/fazer.ai/t/12")).toBe("fazer.ai");
  expect(organizationSlugOfPath("/fazer_ai/")).toBe("fazer_ai");
  expect(organizationSlugOfPath("/acme-json/")).toBe("acme-json");
  expect(isStaticAssetPath("/acme-json")).toBe(false);
  for (const ending of ["js", "json", "png", "txt", "webmanifest", "woff2"]) {
    const path = `/acme.${ending}`;
    expect(isStaticAssetPath(path)).toBe(true);
    expect(organizationSlugOfPath(path)).toBeNull();
  }
  expect(organizationSlugOfPath("/sw.js")).toBeNull();
});
