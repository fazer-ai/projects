import { initErrorReporting } from "@/api/lib/error-reporting";
import { AccountGoneError, ServiceUnavailableError } from "@/api/lib/errors";

// NOTE: Not a test of its own: tests/api/error-reporting.test.ts runs it in a child process, which has to
// die although the server keeps it alive.
await initErrorReporting();
Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
const how = process.argv[2];
if (how === "reject") Promise.reject(new Error("boot failed: private-detail"));
else if (how === "linked")
  Promise.reject(
    new TypeError("no seat for private-name today", {
      cause: new AggregateError(
        [new RangeError("row of private-person refused")],
        "met private-friend today",
      ),
    }),
  );
else if (how === "prisma")
  Promise.reject(
    Object.assign(new Error("where email is private-email"), {
      name: "PrismaClientKnownRequestError",
      code: "P2002",
    }),
  );
else if (how === "401") Promise.reject(new AccountGoneError());
else if (how === "503") Promise.reject(new ServiceUnavailableError());
// NOTE: the second one arrives while the first is on its way.
else
  for (const text of ["boot failed: private-detail", "second: private-second"])
    queueMicrotask(() => {
      throw new Error(text);
    });
