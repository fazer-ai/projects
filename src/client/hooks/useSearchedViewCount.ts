import { useRef } from "react";
import { useViewCounts } from "@/client/contexts/TasksLiveContext";
import { useLiveResource } from "@/client/hooks/useLiveResource";
import { fetchCounts, type ViewCounts } from "@/client/lib/tasks";

// NOTE: fazer-ai/projects#255. The number in a My tasks tab title, beside a list the board's search
// narrows: with no search it is the view's total (the sidebar's counters), and with one it is the
// API's count of the same view narrowed by that search (`GET /views/counts?filter=`), never the
// client's own sum (#224). So "Hoje (2)" over a list of 2, and 0 beside a search that lists
// nothing, as on a person's page (#248). While a new search's number is on its way the last one
// stays, as the list's rows do; with no answer for the search (it failed) the title carries no
// number rather than one the list does not add up to.
export function useSearchedViewCount(
  view: keyof ViewCounts,
  text: string,
): number | undefined {
  const totals = useViewCounts();
  const searched = useLiveResource(
    async (signal) => ({
      text,
      counts: await fetchCounts(signal, {
        field: "text",
        op: "contains",
        value: text,
      }),
    }),
    [text],
    { enabled: text !== "" },
  );
  const last = useRef<typeof searched.data>(undefined);
  if (searched.data?.text === text) last.current = searched.data;
  else if (last.current?.text !== text && searched.error !== null) {
    last.current = undefined;
  }
  if (text === "") return totals?.[view];
  return last.current?.counts[view];
}
