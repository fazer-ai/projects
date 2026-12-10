import { cn } from "@/client/lib/utils";

// NOTE: The project's own color is data (stored `#rrggbb`), so it goes through `style`; without
// one the dot is an outline in the theme's muted tone.
export function ProjectColorDot({
  color,
  className,
}: {
  color: string | null;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block h-2.5 w-2.5 shrink-0 rounded-full",
        { "border border-text-muted": !color },
        className,
      )}
      style={color ? { backgroundColor: color } : undefined}
    />
  );
}
