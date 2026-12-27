import { ArrowRight, Bot, Globe } from "lucide-react";
import { type ReactNode, type Ref, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router";
import { PersonAvatar } from "@/client/components/Avatar";
import { useLeaveModal } from "@/client/components/Modal";
import { usePortalContainer } from "@/client/components/PortalContainer";
import * as PopoverPrimitive from "@/client/components/RadixPopover";
import { Skeleton } from "@/client/components/Skeleton";
import { useLoadOnOpen } from "@/client/hooks/useLoadOnOpen";
import { useResource } from "@/client/hooks/useResource";
import { CAPTURES_ESCAPE_ATTR } from "@/client/lib/keyboard";
import {
  fetchPerson,
  type PersonRef,
  personPath,
} from "@/client/lib/personPage";
import { timezoneOffset, timezonePlace } from "@/client/lib/timezones";
import { cn } from "@/client/lib/utils";

const OWNER_SLOT = "\u2063";

const displayName = (person: { name: string | null; handle: string }) =>
  person.name?.trim() || `@${person.handle}`;

// The person card (fazer-ai/projects#248): whatever shows a person (a name, an avatar, a mention)
// goes inside it and becomes the button that opens the card: photo, name, handle, timezone, whose
// agent it is, and the way to the person's tasks.
// NOTE: a popover, not a tooltip: it holds a link, so it opens on a press (touch and keyboard
// included) and takes the focus, which goes back to the trigger when it closes. The timezone and an
// agent's owner are read when it opens, never with the row that shows the person, and the card is
// drawn once that answer landed (`useLoadOnOpen`, fazer-ai/projects#243): drawn at once with what
// the surface already knows, it grew by a line when the answer was an agent's.
export function PersonCard({
  person,
  children,
  className,
  tabStop = true,
  revealLoadingAfterMs,
}: {
  person: PersonRef;
  children: ReactNode;
  className?: string;
  // NOTE: false for the second trigger of one person on the same line (the avatar beside a name
  // that already opens the card): pressed like the other, but not a second stop for Tab nor a
  // second announcement (aria-hidden).
  tabStop?: boolean;
  revealLoadingAfterMs?: number;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const portalContainer = usePortalContainer();
  const name = displayName(person);
  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger asChild>
        <button
          type="button"
          data-person-card={person.handle}
          tabIndex={tabStop ? undefined : -1}
          // NOTE: a second trigger of the same card on the line (the avatar beside the name) is for
          // the pointer only: the name button already says it, so assistive tech skips this one
          // instead of announcing the person twice (the verifier on fazer-ai/projects#337).
          aria-hidden={tabStop ? undefined : true}
          aria-label={t("person.card.open", "{{name}}: open card", { name })}
          className={cn(
            "inline-flex max-w-full items-center rounded-sm text-left align-baseline transition-colors hover:text-accent data-[state=open]:text-accent",
            className,
          )}
        >
          {children}
        </button>
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal container={portalContainer}>
        <PersonCardPanel
          open={open}
          person={person}
          label={t("person.card.label", "{{name}}'s card", { name })}
          onNavigate={() => setOpen(false)}
          revealLoadingAfterMs={revealLoadingAfterMs}
        />
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

// NOTE: the panel renders the popover's content itself, as the notification bell's does, because
// the person it reads decides when the content shows. It mounts with each opening, so every
// opening reads afresh, and stays through the exit animation with what it showed. `ref` is the
// Portal's: Radix finds the node it waits on for the exit animation through it.
function PersonCardPanel({
  ref,
  open,
  person,
  label,
  onNavigate,
  revealLoadingAfterMs,
}: {
  ref?: Ref<HTMLDivElement>;
  open: boolean;
  person: PersonRef;
  label: string;
  onNavigate: () => void;
  revealLoadingAfterMs?: number;
}) {
  const { t } = useTranslation();
  const to = personPath(person.handle);
  const profile = useResource(
    (signal) => fetchPerson(person.handle, signal),
    [person.handle],
  );
  const shown = profile.data ?? person;
  const gone = profile.error?.status === 404;
  const owner = profile.data?.owner ?? null;
  // NOTE: fazer-ai/projects#1041. The owner's name is a link to the owner's page. The sentence is
  // translated whole and cut at the name, so a locale may put the name anywhere.
  const [beforeOwner = "", afterOwner = ""] = t(
    "person.card.agentOf",
    "Agent of {{owner}}",
    { owner: OWNER_SLOT },
  ).split(OWNER_SLOT);
  const zone = profile.data?.timezone;
  const offset = zone ? timezoneOffset(zone) : "";
  const { slow, live, contentProps, revealClassName } = useLoadOnOpen({
    open,
    loaded: !profile.loading,
    revealLoadingAfterMs,
  });
  return (
    <PopoverPrimitive.Content
      ref={ref}
      align="start"
      sideOffset={6}
      collisionPadding={8}
      aria-label={label}
      {...{ [CAPTURES_ESCAPE_ATTR]: "true" }}
      {...contentProps}
      className={cn(
        "z-(--z-popover) flex w-72 max-w-[calc(100vw-2rem)] flex-col gap-3 rounded-lg border border-border bg-bg-secondary p-4 text-sm text-text-primary shadow-lg data-[state=closed]:animate-out data-[state=closed]:fade-out-0",
        revealClassName,
      )}
    >
      <div className="flex min-w-0 items-center gap-3">
        <PersonAvatar
          name={shown.name}
          handle={shown.handle}
          kind={shown.kind}
          avatarUrl={shown.avatarUrl}
          owner={owner}
          size="lg"
        />
        <div className="flex min-w-0 flex-col">
          <span className="truncate font-semibold text-text-primary">
            {displayName(shown)}
          </span>
          <span className="truncate text-xs text-text-muted">{`@${shown.handle}`}</span>
        </div>
      </div>
      {/* NOTE: once the loading line was shown (a slow answer), the details keep the room of the
          tallest answer, an agent's two lines, until the card closes. */}
      <div className={cn("flex flex-col gap-3", { "min-h-12": slow })}>
        {profile.loading && slow && (
          <div role="status" className="flex flex-col gap-2">
            <span className="sr-only">{t("common.loading", "Loading...")}</span>
            <Skeleton className="h-4 w-40" />
          </div>
        )}
        {gone && (
          <p className="text-text-secondary">
            {t("person.card.gone", "This account is no longer active.")}
          </p>
        )}
        {profile.error && !gone && (
          <p role="alert" className="text-error">
            {t("person.card.failed", "Could not load this person.")}
          </p>
        )}
        {profile.data && (
          <dl className="flex flex-col gap-1.5 text-text-secondary">
            {profile.data.kind === "AGENT" && (
              <div className="flex min-w-0 items-center gap-2">
                <Bot aria-hidden="true" className="h-4 w-4 shrink-0" />
                <dt className="sr-only">{t("person.card.kind", "Kind")}</dt>
                <dd className="min-w-0 truncate">
                  {owner ? (
                    <>
                      {beforeOwner}
                      <CardLink
                        to={personPath(owner.handle)}
                        live={live}
                        onNavigate={onNavigate}
                        className="rounded-sm font-medium text-accent hover:underline"
                      >
                        {displayName(owner)}
                      </CardLink>
                      {afterOwner}
                    </>
                  ) : (
                    t("person.card.agent", "Agent")
                  )}
                </dd>
              </div>
            )}
            <div className="flex min-w-0 items-center gap-2">
              <Globe aria-hidden="true" className="h-4 w-4 shrink-0" />
              <dt className="sr-only">
                {t("person.card.timezone", "Timezone")}
              </dt>
              <dd className="min-w-0 truncate">
                {offset
                  ? `${timezonePlace(profile.data.timezone)} (${offset})`
                  : timezonePlace(profile.data.timezone)}
              </dd>
            </div>
          </dl>
        )}
      </div>
      {!gone && (
        <CardLink
          to={to}
          live={live}
          onNavigate={onNavigate}
          className="inline-flex items-center gap-1.5 self-start rounded-sm font-medium text-accent hover:underline"
        >
          {t("person.card.tasks", "View tasks")}
          <ArrowRight aria-hidden="true" className="h-3.5 w-3.5" />
        </CardLink>
      )}
    </PopoverPrimitive.Content>
  );
}

// A link from the card to a person's page.
function CardLink({
  to,
  live,
  onNavigate,
  className,
  children,
}: {
  to: string;
  live: boolean;
  onNavigate: () => void;
  className: string;
  children?: ReactNode;
}) {
  const navigate = useNavigate();
  const leave = useLeaveModal();
  return (
    <Link
      to={to}
      // NOTE: the link leaves for another page, so inside a modal it goes through
      // `useLeaveModal`: the modal asks first when it holds an unsaved draft
      // (`NavGuardProvider` covers page forms, not a modal's, docs/unsaved-changes.md), and a
      // modal that would outlive the navigation (the project sharing dialog) is closed with
      // it; the task panel closes by the navigation itself. Outside a modal the action just
      // runs. A modified click (a new tab) leaves this page alone and is the browser's.
      onClick={(event) => {
        // NOTE: Radix puts the focus in the card as it opens, on this link, while the card may
        // still be out of sight; an Enter there must not leave for a page nobody chose.
        if (!live) return event.preventDefault();
        if (
          event.defaultPrevented ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        ) {
          return;
        }
        event.preventDefault();
        onNavigate();
        leave(() => navigate(to));
      }}
      className={className}
    >
      {children}
    </Link>
  );
}
