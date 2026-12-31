import { describe, expect, test } from "bun:test";
import { AttachmentRuleError } from "@/api/features/attachments/attachments.model";
import { PhotoRuleError } from "@/api/features/core/principals/photos.service";
import {
  CommentBodyBlankError,
  CommentReactionEmojiError,
} from "@/api/features/tasks/comments/comments.service";
import { LabelTitleBlankError } from "@/api/features/tasks/labels/labels.service";
import { LinkRuleError } from "@/api/features/tasks/links/links.rules";
import { projectError } from "@/api/features/tasks/projects/projects.controller";
import { MembersConflictError } from "@/api/features/tasks/projects/projects.rules";
import { ProjectRuleError } from "@/api/features/tasks/projects/projects.service";
import { RecurrenceRuleError } from "@/api/features/tasks/recurrence/recurrence.rules";
import { ReminderRuleError } from "@/api/features/tasks/reminders/reminders.service";
import { ReviewRuleError } from "@/api/features/tasks/reviews/reviews.rules";
import { StatusRuleError } from "@/api/features/tasks/statuses/statuses.service";
import {
  ANSWERED_CODES,
  REFUSAL_CODES,
} from "@/api/features/tasks/tasks/refusal-codes";
import { tasksRefusal } from "@/api/features/tasks/tasks/tasks.http";
import { IdSetConflictError } from "@/api/features/tasks/tasks/tasks.rules";
import { TaskRuleError } from "@/api/features/tasks/tasks/tasks.service";
import { savedViewRefusal } from "@/api/features/tasks/views/saved-views.controller";
import {
  SavedViewIncompleteError,
  SavedViewOperandError,
  SavedViewRuleError,
} from "@/api/features/tasks/views/saved-views.service";
import { WorkflowRuleError } from "@/api/features/tasks/workflows/workflows.service";
import { RecurrenceSpecError } from "@/shared/recurrence/shorthand";
import { publishedSpec } from "@/tests/utils/published-spec";

type Codes = Record<string, string | null>;

const RAISED: Record<keyof typeof REFUSAL_CODES, (rule: string) => Error> = {
  task: (rule) => new TaskRuleError(rule as never),
  idSet: (set) => new IdSetConflictError(set as never),
  link: (rule) => new LinkRuleError(rule as never),
  text: (which) =>
    which === "labelTitleBlank"
      ? new LabelTitleBlankError()
      : which === "commentBlank"
        ? new CommentBodyBlankError()
        : new CommentReactionEmojiError(),
  review: (rule) => new ReviewRuleError(rule as never),
  reminder: (rule) => new ReminderRuleError(rule as never),
  status: (rule) => new StatusRuleError(rule as never),
  workflow: (rule) => new WorkflowRuleError(rule as never),
  attachment: (rule) => new AttachmentRuleError(rule as never),
  recurrence: (rule) => new RecurrenceRuleError(rule as never),
  recurrenceSpec: (code) => new RecurrenceSpecError(code as never, "refused"),
  project: (rule) => new ProjectRuleError(rule as never),
  projectSet: () => new MembersConflictError(),
  projectIcon: (rule) => new PhotoRuleError(rule as never),
  view: (rule) => new SavedViewRuleError(rule as never),
  viewOperand: (field) => new SavedViewOperandError(field as never, "9"),
  viewState: () => new SavedViewIncompleteError([]),
};

// NOTE: each family through the function its own routes answer with.
function read(error: Error) {
  const view = savedViewRefusal(error);
  if (view)
    return {
      status: view.status,
      error: view.body.error,
      extra: { code: view.body.code },
    };
  return tasksRefusal(error) ?? projectError(error);
}

describe("the refusal codes (fazer-ai/projects#727, #1653)", () => {
  for (const [family, codes] of Object.entries(REFUSAL_CODES)) {
    test(`every ${family} rule answers its own code with a 422, or none with another status`, () => {
      for (const [rule, code] of Object.entries(codes as Codes)) {
        const refusal = read(
          RAISED[family as keyof typeof REFUSAL_CODES](rule),
        );
        expect(refusal?.error).toBeTruthy();
        expect([rule, refusal?.extra?.code ?? null]).toEqual([rule, code]);
        expect([rule, refusal?.status === 422]).toEqual([rule, code !== null]);
      }
    });
  }

  test("no code is answered by two rules", () => {
    expect(new Set(ANSWERED_CODES).size).toBe(ANSWERED_CODES.length);
  });

  test("docs/api.md lists exactly the codes answered", async () => {
    const doc = await Bun.file("docs/api.md").text();
    const section = doc.split("## Refusal codes\n")[1]?.split("\n## ")[0] ?? "";
    const listed = section
      .split("\n")
      .filter((line) => line.startsWith("| ") && line.includes("`"))
      .slice(1)
      .flatMap((line) =>
        [...line.matchAll(/`([a-z0-9_]+)`/g)].map(
          (match) => match[1] as string,
        ),
      );
    expect(listed.sort()).toEqual([...ANSWERED_CODES].sort());
  });

  // NOTE: once, and not on every route: repeated on each 422 the list alone added 100 KB to each spec.
  test("the spec lists every code in the Tasks tag, and only there", async () => {
    const text = await Bun.file("openapi.json").text();
    const { tags } = JSON.parse(text) as {
      tags: { name: string; description: string }[];
    };
    const tasks = tags.find(({ name }) => name === "Tasks")?.description ?? "";
    expect(
      ANSWERED_CODES.filter((code) => !tasks.includes(`\`${code}\``)),
    ).toEqual([]);
    expect(text.split("`recurrence_spec_from_completion`").length - 1).toBe(1);
  });

  // NOTE: a response schema without `code` has Elysia drop it from the answer.
  // NOTE: deleting a view is refused by no rule.
  // The published 422 of a read is the schema's alone, and so is the one of undoing a merge.
  test("every write of the family that a rule refuses declares the code", async () => {
    const spec = await publishedSpec<{
      paths: Record<
        string,
        Record<string, { responses?: Record<string, unknown> }>
      >;
    }>();
    const refusing = Object.entries(spec.paths)
      .filter(([path]) =>
        /^\/v1\/(tasks|comments|labels|statuses|workflows|attachments|recurrence|projects|saved-views)(\/|$)/.test(
          path,
        ),
      )
      .flatMap(([path, operations]) =>
        Object.entries(operations).flatMap(([method, operation]) => {
          const refused = operation.responses?.["422"];
          return refused &&
            method !== "get" &&
            !path.endsWith("/unmerge") &&
            `${method} ${path}` !== "delete /v1/saved-views/{id}"
            ? [{ route: `${method} ${path}`, body: JSON.stringify(refused) }]
            : [];
        }),
      );
    expect(refusing.length).toBeGreaterThan(25);
    expect(
      refusing
        .filter(({ body }) => !body.includes('"code"'))
        .map(({ route }) => route),
    ).toEqual([]);
  });
});
