import { Lock, LockKeyhole } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/client/components/Badge";
import { type AccessMarker, accessMarker } from "@/client/lib/projects";
import { cn } from "@/client/lib/utils";

interface Props {
  node: Parameters<typeof accessMarker>[0];
  // NOTE: the title of the ancestor an inheriting project takes its access from, when known.
  from: string | null;
  className?: string;
}

function useMarkerLabel(marker: AccessMarker, from: string | null): string {
  const { t } = useTranslation();
  if (marker === "private") return t("projects.access.private", "Private");
  if (marker === "restricted") {
    return t("projects.access.restricted", "Restricted");
  }
  return from
    ? t(
        "projects.access.inheritedFrom",
        "Inherits private access from {{name}}",
        {
          name: from,
        },
      )
    : t("projects.access.inherited", "Inherits private access");
}

function MarkerIcon({
  marker,
  className,
  ...rest
}: {
  marker: AccessMarker;
  className?: string;
  role?: string;
  "aria-label"?: string;
  "aria-hidden"?: "true";
}) {
  if (marker === "restricted") {
    return <LockKeyhole className={className} {...rest} />;
  }
  return (
    <Lock
      className={cn(className, { "opacity-60": marker === "inherited" })}
      {...rest}
    />
  );
}

// NOTE: The mark next to a project's title in the tree and the pickers (fazer-ai/projects#204), an
// image with its own accessible name, so a screen reader tells a project that decides its own people
// (Private, Restricted) from one that is closed only because its branch is.
export function ProjectAccessIcon({ node, from, className }: Props) {
  const marker = accessMarker(node);
  const label = useMarkerLabel(marker ?? "private", from);
  if (!marker) return null;
  return (
    <MarkerIcon
      marker={marker}
      role="img"
      aria-label={label}
      className={cn("h-3 w-3 shrink-0 text-text-muted", className)}
    />
  );
}

// NOTE: The same mark as a badge, for the project page's header.
export function ProjectAccessBadge({ node, from, className }: Props) {
  const marker = accessMarker(node);
  const label = useMarkerLabel(marker ?? "private", from);
  if (!marker) return null;
  return (
    <Badge
      className={cn(
        "inline-flex min-w-0 items-center gap-1",
        { "border border-border bg-transparent": marker === "inherited" },
        className,
      )}
    >
      <MarkerIcon marker={marker} aria-hidden="true" className="h-3 w-3" />
      <span className="truncate">{label}</span>
    </Badge>
  );
}
