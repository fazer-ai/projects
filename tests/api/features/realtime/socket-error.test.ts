import { expect, test } from "bun:test";
import { collectErrorEvents } from "@/tests/utils/error-events";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { realtimeController } = await import(
  "@/api/features/realtime/realtime.controller"
);

type ErrorHook = (context: { error: unknown; code?: string }) => void;

// NOTE: Elysia keeps the hooks on the route, and the socket's own is the last one.
const hooks = realtimeController.routes.find((r) => r.method === "WS")?.hooks
  .error as { fn: ErrorHook }[] | undefined;
const onSocketError = (hooks ?? []).at(-1)?.fn as ErrorHook;

test("an error in the socket's own code is one event, and one of the request that opens it is not its", async () => {
  const collected = await collectErrorEvents();
  onSocketError({ error: new Error("subscribe failed") });
  onSocketError({ error: new Error("upgrade failed"), code: "UNKNOWN" });
  const events = await collected.stop();
  expect(events.map((e) => e.exception?.values?.[0]?.value)).toEqual([
    "subscribe failed",
  ]);
  expect(events[0]?.tags).toEqual({ path: "realtime socket" });
});
