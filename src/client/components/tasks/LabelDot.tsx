import { cn } from "@/client/lib/utils";

// A label's color. One with no color draws nothing, and in a list (`inList`) an empty ring, so the
// names stay in one column and the gap does not look like a color that failed to load.
export function LabelDot({
  color,
  inList = false,
}: {
  color: string | null;
  inList?: boolean;
}) {
  if (!color && !inList) return null;
  return (
    <span
      aria-hidden="true"
      className={cn("h-2 w-2 shrink-0 rounded-full", {
        "border border-text-muted": !color,
      })}
      style={color ? { backgroundColor: color } : undefined}
    />
  );
}
