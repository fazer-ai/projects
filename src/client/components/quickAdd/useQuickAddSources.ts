import { useEffect, useState } from "react";
import {
  type ProjectOption,
  projectOptions,
} from "@/client/components/tasks/MoveTaskDialog";
import { useProjectTitle } from "@/client/hooks/useProjectTitle";
import { listPeople, type Person } from "@/client/lib/people";
import { fetchProjectTree } from "@/client/lib/tasks";
import type { QuickAddPerson, QuickAddProject } from "@/shared/quick-add";

export interface QuickAddSources {
  projects: QuickAddProject[];
  people: QuickAddPerson[];
  // NOTE: the full rows, for the pickers' avatars and the projects' paths.
  projectOptions: ProjectOption[];
  personById: ReadonlyMap<string, Person>;
  personalId: string | null;
  // Both lookups settled (a failure counts): until then a `#Project` in the line may not resolve.
  ready: boolean;
  // The project tree did not load: an unknown `#Tag` may be a real project, so it is not text.
  projectsFailed: boolean;
  // The people list did not load: a free-looking `@me` may be someone's handle.
  peopleFailed: boolean;
}

const EMPTY: QuickAddSources = {
  projects: [],
  people: [],
  projectOptions: [],
  personById: new Map(),
  personalId: null,
  ready: false,
  projectsFailed: false,
  peopleFailed: false,
};

// The projects and people the quick add reads names against, loaded each time the modal opens.
// NOTE: a failed load leaves that list empty rather than blocking the capture: the line still
// becomes a task, only without the names it could not check (the offline cache usually answers).
export function useQuickAddSources(open: boolean): QuickAddSources {
  const titleOf = useProjectTitle();
  const [sources, setSources] = useState<QuickAddSources>(EMPTY);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setSources(EMPTY);
    void Promise.allSettled([fetchProjectTree(), listPeople()]).then(
      ([tree, people]) => {
        if (!live) return;
        const options =
          tree.status === "fulfilled"
            ? projectOptions(tree.value, titleOf)
            : [];
        const rows = people.status === "fulfilled" ? people.value : [];
        setSources({
          projects: options.map((option) => ({
            id: option.id,
            title: option.title,
            personal: option.inbox,
          })),
          people: rows.map((person) => ({
            id: person.id,
            handle: person.handle,
            name: person.name ?? person.handle,
            agent: person.kind === "AGENT",
          })),
          projectOptions: options,
          personById: new Map(rows.map((person) => [person.id, person])),
          personalId: options.find((option) => option.inbox)?.id ?? null,
          ready: true,
          projectsFailed: tree.status === "rejected",
          peopleFailed: people.status === "rejected",
        });
      },
    );
    return () => {
      live = false;
    };
  }, [open, titleOf]);
  return sources;
}
