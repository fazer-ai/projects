import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import {
  mockFindUnique,
  mockUser,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

setupPrismaMock();

const { aboutController } = await import(
  "@/api/features/about/about.controller"
);
const { authPlugin, LEGACY_COOKIE_NAME } = await import("@/api/lib/auth");
const { collectDependencyNotices } = await import(
  "@/../scripts/lib/dependency-notices"
);

const BunRequest = globalThis.BunRequest ?? Request;

async function mintCookie(): Promise<string> {
  const minter = new Elysia()
    .use(authPlugin)
    .post("/mint", ({ setAuthCookie }) => setAuthCookie(mockUser));
  const res = await minter.handle(
    new BunRequest("http://localhost/mint", { method: "POST" }),
  );
  return `${LEGACY_COOKIE_NAME}=${await res.text()}`;
}

const app = new Elysia().use(aboutController);

describe("GET /about/dependencies", () => {
  // NOTE: the list is the server's dependency inventory with exact versions.
  test("refuses an anonymous request", async () => {
    const res = await app.handle(
      new BunRequest("http://localhost/about/dependencies"),
    );
    expect(res.status).toBe(401);
  });

  test("answers a signed-in user with the installed direct dependencies", async () => {
    mockFindUnique.mockResolvedValue(mockUser);
    const res = await app.handle(
      new BunRequest("http://localhost/about/dependencies", {
        headers: { Cookie: await mintCookie() },
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { dependencies: unknown[] };
    expect(body.dependencies).toEqual(collectDependencyNotices(process.cwd()));
    expect(body.dependencies.length).toBeGreaterThan(0);
  });
});
