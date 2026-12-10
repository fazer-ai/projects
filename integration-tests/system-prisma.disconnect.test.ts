import { expect, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";

// NOTE: fazer-ai/projects#804 (Codex r8 on #807). The system client is built on a pool of its own
// (`systemPool`, which the request budget's charge also uses), and a script that ends it with
// `$disconnect()` must not be left holding that pool's connections until the idle timeout. In a
// process of its own, because disconnecting the shared client here would end it for every file.
describeIntegration("the system client", () => {
  test("$disconnect() also ends the pool it was built on", async () => {
    const child = Bun.spawn(
      [
        "bun",
        "-e",
        `const m = await import("@/api/lib/system-prisma");
         await m.default.$queryRaw\`SELECT 1\`;
         await m.default.$disconnect();
         console.log(JSON.stringify({ ended: m.systemPool.ended }));`,
      ],
      { cwd: process.cwd(), env: process.env, stdout: "pipe", stderr: "pipe" },
    );
    const out = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(JSON.parse(out.trim().split("\n").at(-1) ?? "{}")).toEqual({
      ended: true,
    });
  });
});
