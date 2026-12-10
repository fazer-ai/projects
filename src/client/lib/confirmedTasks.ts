import type { Task } from "@/client/lib/tasks";

// NOTE: what the task panel keeps per task past itself (Codex r14, r28 and r29 on #437): the newest
// version a save was answered with, the task as that save left it, and the last version shown. They
// are the signed-in person's, so they go when that person changes, and a save answered for an
// earlier session lays nothing here (Codex r48 on #437).
export const confirmedVersions = new Map<string, string>();
export const confirmedTasks = new Map<string, Task>();
export const lastShownTasks = new Map<string, Task>();

let session = 0;

export function confirmedSession(): number {
  return session;
}

export function clearConfirmedTasks(): void {
  session += 1;
  confirmedVersions.clear();
  confirmedTasks.clear();
  lastShownTasks.clear();
}
