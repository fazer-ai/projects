import type { Prisma } from "@/../generated/prisma/client";

// NOTE: The client Prisma hands an interactive transaction: everything the singleton has minus the
// methods that cannot be nested (`$transaction`, `$connect`, ...). Services that must be able to
// run INSIDE someone else's transaction take this type and fall back to the singleton when they
// are called on their own, which is what lets a mutation, its activity and the idempotency ledger
// commit as one.
export type TransactionClient = Prisma.TransactionClient;
