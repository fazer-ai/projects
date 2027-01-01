import { expect, test } from "bun:test";
import type { Prisma } from "@/../generated/prisma/client";
import { redactForReport } from "@/api/lib/error-copy";
import { errorText } from "@/api/lib/error-text";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";

// NOTE: where Prisma and its driver leave the code of Postgres is no contract of theirs, so these are the
// errors a real server gives: an upgrade that moves the code fails here.

type Tx = Prisma.TransactionClient;
const failure = async (work: (tx: Tx) => Promise<unknown>) => {
  const thrown = await prisma.$transaction(work).then(
    () => null,
    (error: unknown) => error,
  );
  if (!(thrown instanceof Error)) throw new Error("nothing failed");
  return thrown;
};
const raise = (code: string) =>
  `RAISE EXCEPTION 'private-row refused' USING ERRCODE = '${code}'`;
const refusedAtCommit = (code: string) => async (tx: Tx) => {
  await tx.$executeRawUnsafe(
    "CREATE TEMP TABLE written (id int) ON COMMIT DROP",
  );
  await tx.$executeRawUnsafe(
    `CREATE FUNCTION pg_temp.refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${raise(code)}; END $$`,
  );
  await tx.$executeRawUnsafe(
    "CREATE CONSTRAINT TRIGGER refuse AFTER INSERT ON written DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pg_temp.refuse()",
  );
  await tx.$executeRawUnsafe("INSERT INTO written VALUES (1)");
};

describeIntegration(
  "the code of a database error, from a real Postgres",
  () => {
    test.each([
      [
        "a raw query",
        async (tx: Tx) =>
          tx.$executeRawUnsafe(`DO $$ BEGIN ${raise("57P01")}; END $$`),
        "PrismaClientKnownRequestError",
        "Prisma error P2010, database error 57P01",
        "private-row refused",
      ],
      [
        "a query of a model",
        async (tx: Tx) => {
          await tx.$executeRawUnsafe(
            `CREATE FUNCTION pg_temp.refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${raise("53100")}; END $$`,
          );
          await tx.$executeRawUnsafe(
            "CREATE TRIGGER refuse BEFORE INSERT ON users FOR EACH ROW EXECUTE FUNCTION pg_temp.refuse()",
          );
          await tx.user.create({
            data: { email: "private-row@example.com", handle: "private-row" },
          });
        },
        "PrismaClientKnownRequestError",
        "Prisma error P2039, database error 53100",
        "private-row refused",
      ],
      [
        "a statement past its time",
        async (tx: Tx) => {
          await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '20ms'");
          await tx.$queryRawUnsafe("SELECT pg_sleep(5)::text");
        },
        "PrismaClientKnownRequestError",
        "Prisma error P2010, database error 57014",
        "canceling statement due to statement timeout",
      ],
      [
        "a commit",
        refusedAtCommit("53100"),
        "DriverAdapterError",
        "database error 53100",
        "private-row refused",
      ],
      [
        "a commit in a deadlock, whose message is only a name",
        refusedAtCommit("40P01"),
        "DriverAdapterError",
        "database error 40P01",
        "private-row refused",
      ],
    ])("%s", async (_name, work, type, label, logged) => {
      const error = await failure(work);
      const safe = redactForReport(error);
      expect(safe.name).toBe(type);
      expect(safe.message).toBe(`${label} (message withheld)`);
      expect(errorText(error)).toContain(logged);
    });
  },
);
