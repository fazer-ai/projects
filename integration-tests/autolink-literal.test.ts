import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { autolinkLiteralStats } from "@/shared/autolinkLiteral";
import { markdownParseStats } from "@/shared/markdown";
import { describeIntegration } from "@/tests/utils/integration-db";
import { type Comment, people, postTaskComment } from "./helpers/collaboration";
import {
  createProject,
  createTask,
  okJson,
  patchTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
  type Task,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#296. micromark's literal autolink tokenizer, which the server's parse ran,
// checks the trail from every character of a run of punctuation inside an address, quadratic:
// `https://fazer.ai/` and 50,000 dots before an `x` took 17.2s of blocked event loop on Bun 1.4.2,
// and a task create, a description PATCH and a comment all parse what they are given. This drives
// that input, inside the 50,000-character limit, through the three routes and counts the work of the
// linear constructs that replaced it: every parse the route ran read the address through them, at
// least one step per character of it, and no more than ten per character per parse. The mention
// next to the address still resolves, and the one glued inside it still does not, as before.
const DOTS = 49_000;
const pathological = (handle: string) =>
  `https://fazer.ai/${".".repeat(DOTS)}x @${handle} https://fazer.ai/u/@ana`;

async function counted<T>(write: () => Promise<T>) {
  const steps = autolinkLiteralStats.steps;
  const parses = markdownParseStats.parses;
  const result = await write();
  return {
    result,
    steps: autolinkLiteralStats.steps - steps,
    parses: markdownParseStats.parses - parses,
  };
}

function expectLinear(work: { steps: number; parses: number }, text: string) {
  expect(work.parses).toBeGreaterThan(0);
  expect(work.steps).toBeGreaterThanOrEqual(DOTS * work.parses);
  expect(work.steps).toBeLessThanOrEqual(10 * text.length * work.parses);
}

describeIntegration("autolink literals through the real app", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("a task create, a description PATCH and a comment parse a pathological address in linear work", async () => {
    const { gabriel, lucas, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "Operação" });

    const description = pathological("lucas");
    expect(description.length).toBeLessThanOrEqual(50_000);
    const created = await counted(() =>
      createTask(asGabriel, {
        title: "t",
        projectId: project.id,
        description,
      }),
    );
    expectLinear(created, description);
    expect(created.result.mentionUserIds).toEqual([lucas.id.toString()]);

    const patched = await counted(async () =>
      okJson<Task>(
        await patchTask(asGabriel, created.result.id, {
          description: pathological("gabriel"),
        }),
      ),
    );
    expectLinear(patched, description);
    expect(patched.result.mentionUserIds).toEqual([gabriel.id.toString()]);

    const commented = await counted(async () =>
      okJson<Comment>(
        await postTaskComment(asGabriel, created.result.id, {
          body: pathological("lucas"),
        }),
        201,
      ),
    );
    expectLinear(commented, description);
    expect(commented.result.mentionedHandles).toEqual(["lucas"]);
  });
});
