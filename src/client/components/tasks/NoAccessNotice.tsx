import { Lock, Users, X } from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import {
  forgetWithoutAccess,
  type NoticeSpot,
  subscribeWithoutAccess,
  withoutAccessAt,
  withoutAccessSentence,
} from "@/client/lib/noAccess";
import { whoSeesProject } from "@/client/lib/people";
import {
  projectAccess,
  subscribeProjectAccess,
} from "@/client/lib/projectAccess";
import { isInbox } from "@/client/lib/projects";

// NOTE: fazer-ai/projects#1126. Under what was just saved: who it assigned or mentioned and cannot see
// it, until dismissed. Whoever may change the project's members gets the way there.
export function NoAccessNotice({
  spot,
  projectId,
  where = "task",
  stillNamed,
}: {
  spot: NoticeSpot;
  projectId: string | undefined;
  where?: "task" | "project";
  // NOTE: the people the assignees or the text name now: one taken out since is no longer told of.
  stillNamed: readonly string[];
}) {
  const { t, i18n } = useTranslation();
  const shell = useSyncExternalStore(subscribeProjectAccess, projectAccess);
  const held = useSyncExternalStore(subscribeWithoutAccess, () =>
    withoutAccessAt(spot),
  );
  const people = held.filter((person) => stillNamed.includes(person.id));

  // NOTE: the access may be given meanwhile (the button below, someone else, this screen closed), or the
  // task moved to a project they see: asked on mount and on each read of the project tree, and whoever
  // has it now leaves the notice. A read that fails leaves it as it is.
  const nodes = shell?.nodes;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `nodes` is the reason to ask again.
  useEffect(() => {
    const waiting = withoutAccessAt(spot);
    if (!projectId || waiting.length === 0) return;
    let live = true;
    whoSeesProject(projectId, waiting)
      .then((ids) => {
        if (live) forgetWithoutAccess(spot, ids);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [nodes, projectId, spot]);

  if (people.length === 0) return null;
  const node = nodes?.find((each) => each.id === projectId);
  const share =
    shell && node?.canManage && !isInbox(node) ? () => shell.share(node) : null;
  return (
    <div
      role="status"
      data-no-access
      className="flex items-start gap-2 rounded-md border border-border bg-warning-soft py-2 pr-2 pl-3 text-sm text-text-primary"
    >
      <Lock
        aria-hidden="true"
        className="mt-0.5 size-4 shrink-0 text-warning"
      />
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        <span className="min-w-0 break-words">
          {withoutAccessSentence(t, i18n.language, people, where)}
        </span>
        {share && (
          <Button variant="secondary" size="sm" onClick={share}>
            <Users aria-hidden="true" />
            {t("projects.menu.sharing", "Privacy and members")}
          </Button>
        )}
      </div>
      <button
        type="button"
        onClick={() => forgetWithoutAccess(spot)}
        aria-label={t("common.dismiss", "Dismiss")}
        className="shrink-0 rounded-md p-1 text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}

// NOTE: beside a person in a list that offers people to a project's task or thread.
export function NoAccessMark() {
  const { t } = useTranslation();
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-xs text-warning">
      <Lock aria-hidden="true" className="size-3 shrink-0" />
      {t("noAccess.mark", "No access")}
    </span>
  );
}
