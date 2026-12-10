import { expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  api,
  createHuman,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { okJson } from "./helpers/tasks";

// NOTE: fazer-ai/projects#274. The admin users list says who is deactivated, so the page can say it
// on the row; it keeps listing them, whatever the role.
describeIntegration("the admin users list and deactivated people", () => {
  test("carries deactivatedAt: null for an active person, the date for a deactivated one", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const gone = await createHuman({
      email: "gone@example.com",
      handle: "gone",
      role: "ADMIN",
    });
    const when = new Date("2026-10-01T12:00:00.000Z");
    await prisma.user.update({
      where: { id: gone.id },
      data: { deactivatedAt: when },
    });
    const asAdmin = withCookie(await sessionCookieFor(admin));
    const page = await okJson<{
      users: Array<{
        email: string;
        role: string;
        deactivatedAt: string | null;
      }>;
    }>(await api("/api/admin/users", { headers: asAdmin }));
    const byEmail = new Map(page.users.map((user) => [user.email, user]));
    expect(byEmail.get("admin@example.com")?.deactivatedAt).toBeNull();
    expect(byEmail.get("gone@example.com")).toMatchObject({
      role: "ADMIN",
      deactivatedAt: when.toISOString(),
    });
  });
});
