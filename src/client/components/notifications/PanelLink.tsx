import type { ReactNode } from "react";
import { Link, useLocation, useNavigate, useResolvedPath } from "react-router";
import { useTaskNavigation } from "@/client/lib/taskLinks";
import { cn } from "@/client/lib/utils";

// NOTE: a link out of the panel. From the task panel (fazer-ai/projects#389) it leaves the task, so a
// plain click goes through the same guard as a notification and a draft is asked about first (Codex
// r1 on #404); a click that opens another tab leaves nothing behind. While the panel is still out of
// sight (useLoadOnOpen) it does nothing. On the address already on screen it replaces the entry, as
// a router Link does, so Back is not spent on the same page (Codex r3 on #1131).
export function PanelLink({
  to,
  live,
  onNavigate,
  className,
  label,
  children,
}: {
  to: string;
  live: boolean;
  onNavigate?: () => void;
  className?: string;
  // NOTE: the accessible name of a link whose content is only an icon.
  label?: string;
  children: ReactNode;
}) {
  const gate = useTaskNavigation();
  const navigate = useNavigate();
  const location = useLocation();
  const target = useResolvedPath(to);
  const here =
    location.pathname === target.pathname &&
    location.search === target.search &&
    location.hash === target.hash;
  return (
    <Link
      to={to}
      onClick={(event) => {
        if (!live) return event.preventDefault();
        onNavigate?.();
        if (
          !gate ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        event.preventDefault();
        gate.guardNavigation(() => navigate(to, { replace: here }));
      }}
      aria-label={label}
      className={cn("transition-colors hover:bg-bg-hover", className)}
    >
      {children}
    </Link>
  );
}
