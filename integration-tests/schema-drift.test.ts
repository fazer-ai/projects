import { expect, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";

// NOTE: fazer-ai/projects#217. The test database is built by running every migration, so diffing
// it against `prisma/schema.prisma` is exactly what `prisma migrate dev` does before writing a new
// migration. An index (or anything else) that a migration created in raw SQL and the schema does
// not declare shows up here as a DROP, and would ship in the next migration someone generates.
describeIntegration("schema drift", () => {
  test("the database the migrations build matches prisma/schema.prisma, so migrate dev has nothing to write", async () => {
    const proc = Bun.spawn(
      [
        "bunx",
        "prisma",
        "migrate",
        "diff",
        "--from-config-datasource",
        "--to-schema",
        "prisma/schema.prisma",
        "--script",
        "--exit-code",
      ],
      {
        env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [script, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    expect({ exitCode, drop: script.includes("DROP") }).toEqual({
      exitCode: 0,
      drop: false,
    });
  }, 60_000);
});
