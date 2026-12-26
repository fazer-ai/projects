import type { ProjectNode } from "@/client/lib/projects";

// NOTE: fazer-ai/projects#1126. The project tree and the way to its "Privacy and members", for the task
// panel, which is mounted beside the pages (`ViewRoutes`) and so outside the shell's providers
// (`Layout`). The shell publishes them while it is on screen, null otherwise.
export interface ProjectAccess {
  nodes: readonly ProjectNode[];
  share: (node: ProjectNode) => void;
}

let current: ProjectAccess | null = null;
const listeners = new Set<() => void>();

export function projectAccess(): ProjectAccess | null {
  return current;
}

export function publishProjectAccess(next: ProjectAccess): () => void {
  current = next;
  for (const listener of listeners) listener();
  return () => {
    if (current !== next) return;
    current = null;
    for (const listener of listeners) listener();
  };
}

export function subscribeProjectAccess(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
