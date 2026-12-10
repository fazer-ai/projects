/// <reference lib="dom" />

import { expect, test } from "bun:test";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#976, Codex r2 on #978. A run carries its own `error` (why it failed), and an
// answer that came with a 2xx is the run whatever it says: the undo of a run that failed after writing
// answers 202 with the run's old error, and is not a refusal.

const failed = {
  id: "5",
  status: "FAILED",
  error: "import_failed",
  undo: { requestedAt: "x", paused: null, removed: {}, left: {} },
};

// NOTE: what the list route answers with a 2xx.
let listAnswer: unknown = { data: [] };

await stubModule("@/client/lib/api", {
  api: {
    api: {
      v1: {
        imports: Object.assign(
          (_: { id: string }) => ({
            undo: {
              post: async () => ({ data: failed, error: null }),
            },
            delete: async () => ({
              data: null,
              error: { status: 409, value: { error: "Não dá para cancelar." } },
            }),
          }),
          { get: async () => ({ data: listAnswer, error: null }) },
        ),
      },
    },
  },
});

const { undoImport, cancelImport, sha256Of, listImports } = await import(
  "@/client/lib/imports"
);

test("a run answered with a 2xx is the run, even with an error of its own", async () => {
  expect(await undoImport("5", "k")).toEqual(failed as never);
});

test("a refusal of the API is still thrown with its message", async () => {
  await expect(cancelImport("5")).rejects.toThrow("Não dá para cancelar.");
});

test("a file past 256 MiB is not read to be hashed, and a smaller one is", async () => {
  let read = 0;
  const blob = (size: number) =>
    ({
      size,
      arrayBuffer: async () => {
        read += 1;
        return new Uint8Array([1, 2, 3]).buffer;
      },
    }) as unknown as Blob;
  expect(await sha256Of(blob(256 * 1024 * 1024 + 1))).toBeUndefined();
  expect(read).toBe(0);
  expect(await sha256Of(blob(3))).toBe(
    "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81",
  );
  expect(read).toBe(1);
});

test("a 2xx list without its array is an error, never a list", async () => {
  listAnswer = { error: "proxy page" };
  await expect(listImports()).rejects.toThrow();
  listAnswer = { data: [] };
  expect(await listImports()).toEqual([]);
});
