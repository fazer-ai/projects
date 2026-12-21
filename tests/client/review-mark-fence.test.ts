import { describe, expect, test } from "bun:test";

// NOTE: fazer-ai/projects#260, Codex r5 on #262. A task under review carries a visible mark in every
// list and board of a project, and the Gantt went without it because its row is not a `TaskRow`.
// This is the list of everything in the client that draws a task by its title, each with the
// decision taken for it: the mark, or the reason there is none. A new file that draws a task's
// title fails here until it is given one.
const DECISIONS: Record<string, { mark: boolean; why: string }> = {
  "src/client/components/tasks/TaskRow.tsx": {
    mark: true,
    why: "every list, the Kanban card, Today's review lists, a person's page",
  },
  "src/client/components/board/GanttView.tsx": {
    mark: true,
    why: "the chart's own row; its No date list is TaskRow's",
  },
  "src/client/components/board/TaskBoard.tsx": {
    mark: false,
    why: "names a task in what it announces of a drag; its rows are TaskRow's and the Gantt's",
  },
  "src/client/components/tasks/TaskPanelBody.tsx": {
    mark: false,
    why: "the task's own panel, which shows the request whole (TaskReview)",
  },
  "src/client/components/tasks/TaskSearchField.tsx": {
    mark: false,
    why: "the header search: a way to a task by its title, not a list of work",
  },
  "src/client/components/tasks/TaskLinks.tsx": {
    mark: false,
    why: "linked tasks in the panel: a link carries the other task's id and title only",
  },
  "src/client/components/notifications/NotificationItem.tsx": {
    mark: false,
    why: "a notification names its task; a review's own notification says what happened",
  },
  "src/client/components/tasks/MergeTaskDialog.tsx": {
    mark: false,
    why: "a search for the task that stays in a merge; the dry run's preview says when a review ends",
  },
  "src/client/components/tasks/MoveTaskDialog.tsx": {
    mark: false,
    why: "a dialog about one task, opened from a row that has the mark",
  },
  "src/client/components/tasks/SetDateButton.tsx": {
    mark: false,
    why: "a control of one row, named after its task for a screen reader",
  },
  "src/client/components/MarkdownView.tsx": {
    mark: false,
    why: "a `#123` reference in someone's text names the task (fazer-ai/projects#571); it is not a list of work",
  },
  "src/client/pages/TrashPage.tsx": {
    mark: false,
    why: "the trash: a deleted task has no open review, the deletion ended it",
  },
  "src/client/pages/settings/ImportSection.tsx": {
    mark: false,
    why: "the undo's confirmation names the tasks added on top of an import, which the undo trashes; not a list of work",
  },
};

// NOTE: a task drawn by its title: `{task.title}`, `{link.task.title}`, `{notification.task.title}`
// inside JSX or a template, or a `taskTitle` prop.
const DRAWS_A_TASK =
  /[{$][^{}\n]*\b(task|hit|result)\??\.(task\??\.)?title\b[^{}\n]*\}|\btaskTitle\b/;

async function drawers(): Promise<string[]> {
  const found: string[] = [];
  for (const rel of new Bun.Glob("**/*.tsx").scanSync("src/client")) {
    const path = `src/client/${rel}`;
    if (DRAWS_A_TASK.test(await Bun.file(path).text())) found.push(path);
  }
  return found.sort();
}

describe("review mark fence (fazer-ai/projects#260)", () => {
  test("every file that draws a task by its title has a decision about the mark", async () => {
    expect(await drawers()).toEqual(Object.keys(DECISIONS).sort());
  });

  test("the ones that carry the mark read the task's review", async () => {
    for (const [path, { mark }] of Object.entries(DECISIONS)) {
      const source = await Bun.file(path).text();
      // NOTE: the mark's own attribute, `data-review`, not a longer one that starts the same way:
      // `data-review-section` is the place of a review note that a link in it reads (#571).
      const reads =
        /\breview\b/.test(source) && /data-review(?![\w-])/.test(source);
      expect(`${path}: ${reads}`).toBe(`${path}: ${mark}`);
    }
  });

  test("the matcher catches a new renderer", () => {
    expect(DRAWS_A_TASK.test("<span>{task.title}</span>")).toBe(true);
    expect(
      DRAWS_A_TASK.test(
        ["`#$", "{link.task.id} $", "{link.task.title}`"].join(""),
      ),
    ).toBe(true);
    expect(DRAWS_A_TASK.test("<Row taskTitle={x} />")).toBe(true);
    expect(DRAWS_A_TASK.test("<h1>{project.title}</h1>")).toBe(false);
  });
});
