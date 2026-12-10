import { useState } from "react";
import { useMe } from "@/client/contexts/MeContext";
import { useTasksLive } from "@/client/contexts/TasksLiveContext";
import { todayIn } from "@/client/lib/taskDates";

// NOTE: the reader's calendar date, read again on every reread of the live views (`useTasksLive`),
// which the turn of the day in the reader's zone runs too: a screen left open past midnight moves
// its "today" with its tasks, instead of keeping yesterday's until something else renders it.
export function useToday(): string {
  const { timezone } = useMe();
  const [, setTick] = useState(0);
  useTasksLive(async () => setTick((tick) => tick + 1));
  return todayIn(timezone);
}
