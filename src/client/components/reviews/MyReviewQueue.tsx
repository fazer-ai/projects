import { ReviewQueue } from "@/client/components/reviews/ReviewQueue";
import { cn } from "@/client/lib/utils";

// NOTE: the list of what waits on my review as My tasks' first section, above the board's groups
// (fazer-ai/projects#397), in Today and in All; a bounded strip of its own under a layout that
// fills the page, and nothing at all when the list is empty.
export function MyReviewQueue({
  text,
  fills,
}: {
  text: string;
  fills: boolean;
}) {
  return (
    <div
      className={cn("flex shrink-0 flex-col empty:hidden", {
        "max-h-[40dvh] overflow-y-auto": fills,
      })}
    >
      <ReviewQueue side="me" text={text} />
    </div>
  );
}
