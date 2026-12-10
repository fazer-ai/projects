// NOTE: fazer-ai/projects#648 (Codex r3 on #747). A process holds two pools since row-level security:
// the app's client and the system client (`system-prisma.ts`). `DATABASE_POOL_MAX` is sized against
// Postgres' `max_connections` as the whole process's ceiling, so the two split it instead of each
// taking it: a quarter (rounded up) for the system client, the rest for the app, at least one each.
// A budget of 1 is the one case the two cannot fit in, and opens 2.
export function splitPoolBudget(max: number): { app: number; system: number } {
  const system = Math.max(1, Math.ceil(max / 4));
  return { app: Math.max(1, max - system), system };
}
