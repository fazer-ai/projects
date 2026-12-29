import { ChevronRight, Plus, X } from "lucide-react";
import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PersonAvatar } from "@/client/components/Avatar";
import { Button } from "@/client/components/Button";
import { PersonCard } from "@/client/components/people/PersonCard";
import { useToast } from "@/client/components/Toast";
import {
  type PickerOption,
  PickerPopover,
} from "@/client/components/tasks/PickerPopover";
import { personOption } from "@/client/components/tasks/personOption";
import { useMe } from "@/client/contexts/MeContext";
import {
  projectCommentsKey,
  useTasksLive,
} from "@/client/contexts/TasksLiveContext";
import { useResource } from "@/client/hooks/useResource";
import { searchFollowerCandidates } from "@/client/lib/people";
import { personLabel } from "@/client/lib/reviews";
import { tick } from "@/client/lib/taskParts";
import {
  addFollower,
  type Follower,
  type FollowTarget,
  fetchProjectFollowers,
  removeFollower,
} from "@/client/lib/tasks";
import { cn, errorMessage } from "@/client/lib/utils";

const FACES = 4;

// NOTE: fazer-ai/projects#736. Who follows the task, one quiet line under the conversation that opens into
// the list: whoever sees the task may add or remove anyone, since following only decides who is told.
// The list comes with the task the panel read (`GET /tasks/:id`), so opening a panel still costs one
// request (fazer-ai/projects#297); `asOf` is when that read started.
export function TaskFollowers({
  taskId,
  ...props
}: {
  taskId: string;
  followers: Follower[] | undefined;
  asOf: number | undefined;
}) {
  return <Followers target={{ type: "TASK", id: taskId }} {...props} />;
}

// NOTE: fazer-ai/projects#1564. Who follows a project's comment thread, under it. The project's page does
// not carry the list, so it is read when the thread opens, and again with the thread's comments, since
// a comment subscribes whoever wrote it. A read that failed leaves the line out: the thread over it
// says what went wrong.
export function ProjectFollowers({ projectId }: { projectId: string }) {
  const read = useResource(async () => {
    const asOf = tick();
    return { followers: await fetchProjectFollowers(projectId), asOf };
  }, [projectId]);
  useTasksLive(read.reload, { commentsOf: projectCommentsKey(projectId) });
  return (
    <Followers
      target={{ type: "PROJECT", id: projectId }}
      followers={read.data?.followers}
      asOf={read.data?.asOf}
    />
  );
}

function Followers({
  target,
  followers,
  asOf,
}: {
  target: FollowTarget;
  followers: Follower[] | undefined;
  asOf: number | undefined;
}) {
  const ofTask = target.type === "TASK";
  const { t } = useTranslation();
  const { showToast } = useToast();
  const me = useMe().me?.user;
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const { invalidateComments } = useTasksLive();
  // NOTE: what this tab's own write left, shown until a read of the task that started after it lands:
  // one already on its way answers with the list from before.
  const [written, setWritten] = useState<{
    list: Follower[];
    at: number;
  } | null>(null);
  // NOTE: a write's answer replaces the task on screen without this list, which then stays as it was.
  const known = useRef<Follower[] | undefined>(undefined);
  if (written && (asOf ?? 0) <= written.at) known.current = written.list;
  else if (followers) known.current = followers;

  const reasonLabel = (reason: Follower["reason"]): string => {
    switch (reason) {
      case "AUTHOR":
        return t("task.followers.reasons.author", "created the task");
      case "ASSIGNEE":
        return t("task.followers.reasons.assignee", "assigned");
      case "COMMENTER":
        return t("task.followers.reasons.commenter", "commented");
      case "MENTIONED":
        return t("task.followers.reasons.mentioned", "mentioned");
      case "MANUAL":
        return t("task.followers.reasons.manual", "added manually");
      default:
        reason satisfies never;
        return "";
    }
  };

  // NOTE: a task created offline has no list until the server has the task.
  if (!known.current) return null;
  const list = known.current;
  const ids = new Set(list.map(({ user }) => user.id));
  const following = me !== undefined && ids.has(me.id);

  // NOTE: `known` at once, not at the next render: two answers may land in the same one.
  const write = (next: Follower[]) => {
    known.current = next;
    setWritten({ list: next, at: tick() });
  };
  const set = async (person: { id: string; label: string }, add: boolean) => {
    if (busy.has(person.id)) return;
    setBusy((now) => new Set(now).add(person.id));
    try {
      if (add) {
        const added = await addFollower(target, person.id);
        write([
          ...(known.current ?? []).filter(({ user }) => user.id !== person.id),
          added,
        ]);
      } else {
        await removeFollower(target, person.id);
        write(
          (known.current ?? []).filter(({ user }) => user.id !== person.id),
        );
      }
    } catch (err) {
      showToast(
        errorMessage(
          t,
          err,
          add
            ? t("task.followers.addFailed", "{{name}} was not added.", {
                name: person.label,
              })
            : t("task.followers.removeFailed", "{{name}} was not removed.", {
                name: person.label,
              }),
        ),
        "error",
      );
    } finally {
      // NOTE: the task and its activity, or the project's thread, a refusal included: the list it was about may have moved.
      invalidateComments(ofTask ? target.id : projectCommentsKey(target.id));
      setBusy((now) => {
        const left = new Set(now);
        left.delete(person.id);
        return left;
      });
    }
  };
  const load = async (query: string): Promise<PickerOption[]> =>
    (await searchFollowerCandidates(target)(query)).map((person) =>
      personOption(person, t),
    );

  return (
    <section
      aria-label={t("task.followers.title", "Followers")}
      // NOTE: the panel's column spaces its sections, and the thread's sheet does not.
      className={cn("flex flex-col gap-2 border-t border-border pt-3", {
        "mt-4": !ofTask,
      })}
      data-task-followers
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          onClick={() => setOpen(!open)}
          className="-ml-1 inline-flex min-w-0 items-center gap-2 rounded-md px-1 py-0.5 text-xs text-text-secondary transition-colors hover:text-text-primary"
        >
          <ChevronRight
            className={cn("h-3.5 w-3.5 shrink-0 transition-transform", {
              "rotate-90": open,
            })}
            aria-hidden="true"
          />
          {!open && list.length > 0 && (
            <span className="flex shrink-0 items-center gap-1">
              {list.slice(0, FACES).map(({ user }) => (
                <PersonAvatar
                  key={user.id}
                  name={user.name}
                  handle={user.handle}
                  kind={user.kind}
                  avatarUrl={user.avatarUrl}
                  owner={user.owner}
                  size="xs"
                />
              ))}
            </span>
          )}
          <span className="truncate">
            {list.length === 0
              ? ofTask
                ? t("task.followers.none", "Nobody follows this task")
                : t(
                    "projects.followers.none",
                    "Nobody follows this conversation",
                  )
              : ofTask
                ? t(
                    "task.followers.count",
                    "{{count}} people follow this task",
                    { count: list.length },
                  )
                : t(
                    "projects.followers.count",
                    "{{count}} people follow this conversation",
                    { count: list.length },
                  )}
          </span>
        </button>
        {me && (
          <Button
            size="sm"
            variant="ghost"
            loading={busy.has(me.id)}
            onClick={() =>
              void set({ id: me.id, label: personLabel(me) }, !following)
            }
          >
            {following
              ? t("task.followers.stop", "Stop following")
              : t("task.followers.follow", "Follow")}
          </Button>
        )}
      </div>
      {open && (
        <div id={listId} className="flex flex-col gap-2">
          {list.length > 0 && (
            <ul className="flex flex-col gap-1">
              {list.map(({ user, reasons }) => {
                const label = personLabel(user);
                return (
                  <li
                    key={user.id}
                    className="flex items-center gap-2 text-sm text-text-primary"
                  >
                    <PersonCard
                      person={user}
                      className="min-w-0 gap-2 rounded-full"
                    >
                      <PersonAvatar
                        name={user.name}
                        handle={user.handle}
                        kind={user.kind}
                        avatarUrl={user.avatarUrl}
                        owner={user.owner}
                      />
                      <span className="min-w-0 truncate">{label}</span>
                    </PersonCard>
                    <span className="min-w-0 flex-1 truncate text-xs text-text-muted">
                      {user.name?.trim() ? `@${user.handle} · ` : ""}
                      {reasons.map(reasonLabel).join(", ")}
                    </span>
                    <button
                      type="button"
                      disabled={busy.has(user.id)}
                      onClick={() => void set({ id: user.id, label }, false)}
                      aria-label={t(
                        "task.followers.remove",
                        "Remove {{name}} from the followers",
                        { name: label },
                      )}
                      className="shrink-0 rounded-full p-1 text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <PickerPopover
            title={
              ofTask
                ? t("task.followers.pick", "Who follows the task")
                : t("projects.followers.pick", "Who follows the conversation")
            }
            trigger={
              <Button size="sm" variant="secondary" className="self-start">
                <Plus aria-hidden="true" />
                {t("task.followers.add", "Add person")}
              </Button>
            }
            about={target.id}
            selectedIds={ids}
            load={load}
            onToggle={set}
          />
        </div>
      )}
    </section>
  );
}
