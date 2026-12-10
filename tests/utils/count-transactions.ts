import { AsyncLocalStorage } from "node:async_hooks";
import type { PrismaClient } from "@/../generated/prisma/client";

// NOTE: Counts the transactions opened through a Prisma client, for a test that has to tell ONE
// transaction from work split across two (a code spent and an account created apart can lose one
// without the other) or from none at all. The services import the `@/api/lib/prisma`
// singleton instead of taking a client, so the count is installed ON that client, in place, and
// `restore()` puts the original method back. Three answers, and picking the wrong one is a flake:
// `heldHere` asks whether the CALLER runs inside a transaction now, from its own async context;
// `open` counts transactions in flight anywhere through the client (a leak check); `total` counts
// every transaction since the install. Adapted from fazer-ai/agents (tests/utils/counting-base.ts),
// which wraps an injected client instead.
export function countTransactions(client: PrismaClient): {
  heldHere: () => boolean;
  open: () => number;
  total: () => number;
  restore: () => void;
} {
  let open = 0;
  let total = 0;
  const inside = new AsyncLocalStorage<true>();
  const target = client as unknown as {
    $transaction: (...args: unknown[]) => Promise<unknown>;
  };
  const original = target.$transaction;
  target.$transaction = async (...args: unknown[]) => {
    open += 1;
    total += 1;
    try {
      return await inside.run(true, () => original.apply(client, args));
    } finally {
      open -= 1;
    }
  };
  return {
    heldHere: () => inside.getStore() === true,
    open: () => open,
    total: () => total,
    restore: () => {
      target.$transaction = original;
    },
  };
}
