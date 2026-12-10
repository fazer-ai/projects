import { projectPathPrefix } from "@/client/lib/projects";
import { cn } from "@/client/lib/utils";

// NOTE: fazer-ai/projects#581. A picker row's name, with the path of a search hit before it
// ("Clientes › Acme Máquinas"). The path gives way first: the name keeps its width (up to the whole
// row) and the path is cut on its own in what is left, so a long breadcrumb never hides the name
// that tells two hits apart (Codex r2 on #584). `whitespace-pre` keeps the space after the last separator, which a nowrap box would drop.
export function ProjectHitName({
  path,
  title,
  titleClassName,
}: {
  path: readonly string[];
  title: string;
  titleClassName?: string;
}) {
  return (
    <span className="flex min-w-0 flex-1">
      {path.length > 0 && (
        <span className="min-w-0 truncate whitespace-pre text-text-muted">
          {projectPathPrefix(path)}
        </span>
      )}
      <span className={cn("max-w-full shrink-0 truncate", titleClassName)}>
        {title}
      </span>
    </span>
  );
}
