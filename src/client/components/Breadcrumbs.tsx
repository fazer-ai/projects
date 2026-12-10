import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import { ChevronRight, MoreHorizontal } from "lucide-react";
import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation } from "react-router";
import { usePortalContainer } from "@/client/components/PortalContainer";
import { ProjectGlyph } from "@/client/components/projects/ProjectGlyph";
import {
  menuContentCls,
  menuItemCls,
} from "@/client/components/projects/ProjectMenu";
import {
  type TrailCrumb,
  trailBelongsTo,
  useCurrentPageTrail,
} from "@/client/contexts/PageTrailContext";
import { buildBreadcrumbs } from "@/client/lib/breadcrumbs";
import { cn } from "@/client/lib/utils";

interface Crumb extends TrailCrumb {
  key: string;
}

export function Breadcrumbs() {
  const { t } = useTranslation();
  const location = useLocation();
  const pageTrail = useCurrentPageTrail();
  // NOTE: a page's own trail (a project's ancestors, from its detail) wins over the static routes,
  // but only on the page that set it.
  const own =
    pageTrail && trailBelongsTo(pageTrail, location.pathname)
      ? pageTrail.crumbs
      : null;
  const crumbs: Crumb[] = own
    ? own.map((crumb, index) => ({
        ...crumb,
        key: crumb.to ?? `page:${index}`,
      }))
    : buildBreadcrumbs(location.pathname).map((crumb) => ({
        key: crumb.to ?? `current:${crumb.labelKey}`,
        // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments in src/client/lib/breadcrumbs.ts
        label: t(crumb.labelKey, crumb.defaultLabel),
        to: crumb.to,
      }));

  if (crumbs.length === 0) return null;
  // NOTE: below `md` only a page's own trail shows (the project page has no path of its own any
  // more), folded to the parent; the ancestors above it sit behind a "…" menu, so the header never
  // scrolls sideways on a phone. On desktop a deep path keeps its root and its parent and folds the
  // ancestors between them the same way, so a long path does not squeeze every name to "Ac…".
  const hasOwn = own !== null;
  const folded = hasOwn ? crumbs.slice(0, -2) : [];
  const foldedDesktop = hasOwn ? crumbs.slice(1, -2) : [];

  return (
    <nav
      aria-label={t("nav.breadcrumbs", "Breadcrumbs")}
      className={cn("min-w-0 items-center", {
        // NOTE: grows on a phone (it sits between the logo and the controls); on desktop it only
        // takes what the controls leave, and shrinks under a long path instead of pushing them out.
        "flex flex-1 md:flex-initial": hasOwn,
        "hidden md:flex": !hasOwn,
      })}
    >
      <ol className="relative flex min-w-0 items-center gap-1 overflow-hidden text-sm">
        {folded.length > 0 && (
          <li className="flex shrink-0 items-center md:hidden">
            <FoldedCrumbs crumbs={folded} />
          </li>
        )}
        {crumbs.map((crumb, index) => {
          const isLast = index === crumbs.length - 1;
          const inDesktopFold = index >= 1 && index <= foldedDesktop.length;
          return (
            // NOTE: on the static routes the ancestors keep their names (up to a cap) and the current
            // crumb is what truncates. A project's path can be long, so there every crumb gives way,
            // each down to a few letters; a deep one folds its middle (see `foldedDesktop`).
            <Fragment key={crumb.key}>
              <li
                className={cn("items-center gap-1", {
                  "flex min-w-0": isLast && !hasOwn,
                  "flex max-w-48 shrink-0": !isLast && !hasOwn,
                  // NOTE: on a phone the project's own title is the page's heading right below, so
                  // the header gives its room to the parent and keeps the current crumb for screen
                  // readers only.
                  "sr-only md:not-sr-only md:flex md:min-w-0": isLast && hasOwn,
                  "flex min-w-0 md:max-w-48 md:min-w-16":
                    !isLast && hasOwn && index >= folded.length,
                  "hidden md:flex md:max-w-48 md:min-w-16":
                    index < folded.length && !inDesktopFold,
                  hidden: inDesktopFold,
                })}
              >
                {index > 0 && (
                  <ChevronRight
                    className="h-3.5 w-3.5 shrink-0 text-text-muted"
                    aria-hidden="true"
                  />
                )}
                {crumb.to && !isLast ? (
                  <Link
                    to={crumb.to}
                    className="flex min-w-0 items-center gap-1.5 rounded px-1.5 py-0.5 text-text-secondary transition-colors hover:bg-bg-tertiary hover:text-text-primary"
                  >
                    {crumb.glyph && <ProjectGlyph project={crumb.glyph} />}
                    <span className="truncate">{crumb.label}</span>
                  </Link>
                ) : (
                  <>
                    {crumb.glyph && (
                      <ProjectGlyph project={crumb.glyph} className="ml-1.5" />
                    )}
                    <span
                      aria-current={isLast ? "page" : undefined}
                      className="truncate px-1.5 py-0.5 font-medium text-text-primary"
                    >
                      {crumb.label}
                    </span>
                  </>
                )}
              </li>
              {index === 0 && foldedDesktop.length > 0 && (
                <li className="hidden shrink-0 items-center gap-1 md:flex">
                  <ChevronRight
                    className="h-3.5 w-3.5 shrink-0 text-text-muted"
                    aria-hidden="true"
                  />
                  <FoldedCrumbs crumbs={foldedDesktop} />
                </li>
              )}
            </Fragment>
          );
        })}
      </ol>
    </nav>
  );
}

function FoldedCrumbs({ crumbs }: { crumbs: Crumb[] }) {
  const portalContainer = usePortalContainer();
  const { t } = useTranslation();
  return (
    <DropdownMenuPrimitive.Root>
      <DropdownMenuPrimitive.Trigger asChild>
        <button
          type="button"
          aria-label={t("nav.foldedPath", "Show the rest of the path")}
          className="flex h-6 w-6 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary data-[state=open]:bg-bg-hover"
        >
          <MoreHorizontal aria-hidden="true" className="h-4 w-4" />
        </button>
      </DropdownMenuPrimitive.Trigger>
      <DropdownMenuPrimitive.Portal container={portalContainer}>
        <DropdownMenuPrimitive.Content
          align="start"
          sideOffset={4}
          collisionPadding={8}
          className={menuContentCls}
        >
          {crumbs.map((crumb) => (
            <DropdownMenuPrimitive.Item
              key={crumb.key}
              asChild
              className={menuItemCls}
            >
              <Link to={crumb.to ?? "#"}>
                {crumb.glyph && <ProjectGlyph project={crumb.glyph} />}
                <span className="truncate">{crumb.label}</span>
              </Link>
            </DropdownMenuPrimitive.Item>
          ))}
        </DropdownMenuPrimitive.Content>
      </DropdownMenuPrimitive.Portal>
    </DropdownMenuPrimitive.Root>
  );
}
