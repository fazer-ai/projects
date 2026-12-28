import { useCallback, useEffect, useState } from "react";
import {
  type ProjectOption,
  projectOptions,
} from "@/client/components/tasks/MoveTaskDialog";
import { useProjectTitle } from "@/client/hooks/useProjectTitle";
import { listPeople, type Person } from "@/client/lib/people";
import { fetchLabels, fetchProjectTree, type Label } from "@/client/lib/tasks";
import type { QuickAddPerson, QuickAddProject } from "@/shared/quick-add";

export interface QuickAddSources {
  projects: QuickAddProject[];
  people: QuickAddPerson[];
  // NOTE: the full rows, for the pickers' avatars and the projects' paths.
  projectOptions: ProjectOption[];
  personById: ReadonlyMap<string, Person>;
  personalId: string | null;
  labels: Label[];
  // The lookups settled (a failure counts): until then a `#Project` in the line may not resolve.
  ready: boolean;
  // The project tree did not load: an unknown `#Tag` may be a real project, so it is not text.
  projectsFailed: boolean;
  // The people list did not load: a free-looking `@me` may be someone's handle.
  peopleFailed: boolean;
  // The label list did not load: every `+word` stays in the title.
  labelsFailed: boolean;
}

const EMPTY: QuickAddSources = {
  projects: [],
  people: [],
  projectOptions: [],
  personById: new Map(),
  personalId: null,
  labels: [],
  ready: false,
  projectsFailed: false,
  peopleFailed: false,
  labelsFailed: false,
};

// The projects, people and labels the quick add reads names against, loaded each time the modal opens.
// NOTE: a failed load leaves that list empty rather than blocking the capture: the line still
// becomes a task, only without the names it could not check (the offline cache usually answers).
export function useQuickAddSources(open: boolean): QuickAddSources & {
  retry: () => void;
  // The labels for their picker, asked for again when they did not load.
  loadLabels: () => Promise<Label[]>;
} {
  const titleOf = useProjectTitle();
  const [sources, setSources] = useState<QuickAddSources>(EMPTY);
  const [attempt, setAttempt] = useState(0);
  // NOTE: what already loaded, and the flag that a lookup failed, stay until the new answer.
  const retry = useCallback(() => {
    setSources((current) => ({ ...current, ready: false }));
    setAttempt((current) => current + 1);
  }, []);
  useEffect(() => {
    // NOTE: on opening, not on closing: the line is still drawn while the modal fades out.
    if (open) setSources(EMPTY);
  }, [open]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new attempt loads the lists again
  useEffect(() => {
    if (!open) return;
    let live = true;
    void Promise.allSettled([
      fetchProjectTree(),
      listPeople(),
      fetchLabels(),
    ]).then(([tree, people, labels]) => {
      if (!live) return;
      const options =
        tree.status === "fulfilled" ? projectOptions(tree.value, titleOf) : [];
      const rows = people.status === "fulfilled" ? people.value : [];
      setSources((current) => ({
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
        labels: labels.status === "fulfilled" ? labels.value : current.labels,
        ready: true,
        projectsFailed: tree.status === "rejected",
        peopleFailed: people.status === "rejected",
        labelsFailed:
          labels.status === "rejected" && current.labels.length === 0,
        // NOTE: a retry that loses the people keeps the ones it had, already read in the line.
        ...(people.status === "rejected" &&
          current.personById.size > 0 && {
            people: current.people,
            personById: current.personById,
            peopleFailed: false,
          }),
      }));
    });
    return () => {
      live = false;
    };
  }, [open, titleOf, attempt]);
  const { labels, labelsFailed, ready } = sources;
  const loadLabels = useCallback(async () => {
    // NOTE: before the first answer the empty list is not one: the picker would say there are none.
    if (!labelsFailed && (ready || labels.length > 0)) return labels;
    const loaded = await fetchLabels();
    setSources((current) => ({
      ...current,
      labels: loaded,
      labelsFailed: false,
    }));
    return loaded;
  }, [labels, labelsFailed, ready]);
  return { ...sources, retry, loadLabels };
}
