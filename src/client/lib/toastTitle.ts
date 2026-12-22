import { taskNumber } from "@/client/lib/offlineQueue";

// NOTE: fazer-ai/projects#479. A toast that offers Undo names the task it acted on, by its #id and
// title, so the right one can be picked when several are on screen (ten completed in a row all read
// "Task completed"). The title goes in whole up to a length a toast holds on a phone in two or three
// lines, and past it is cut with an ellipsis, by characters as the person sees them (an emoji is
// never split in half).
export const TOAST_TITLE_MAX = 60;

export function toastTitle(title: string): string {
  const shown = title.trim().replace(/\s+/g, " ");
  const chars = Array.from(
    new Intl.Segmenter().segment(shown),
    (part) => part.segment,
  );
  if (chars.length <= TOAST_TITLE_MAX) return shown;
  return `${chars
    .slice(0, TOAST_TITLE_MAX - 1)
    .join("")
    .trimEnd()}…`;
}

// NOTE: fazer-ai/projects#1361. A task that has not reached the server has no number yet, so a toast
// names it by the title alone.
export function toastTask(task: { id: string; title: string }): string {
  const number = taskNumber(task.id);
  const title = `“${toastTitle(task.title)}”`;
  return number === null ? title : `${number} ${title}`;
}
