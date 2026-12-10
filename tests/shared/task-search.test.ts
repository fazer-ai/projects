import { expect, test } from "bun:test";
import { taskInSearch } from "@/shared/task-search";

const read = (text: string) => {
  const found = taskInSearch(text);
  if (!found) return "none";
  return found.link === null
    ? `${found.number}`
    : `${found.number} via ${found.link.slug ?? "no slug"}`;
};

test("a task's number, #number or link is read as that number, with the link's slug; anything else is not", () => {
  const cases: Array<[string, string]> = [
    ["412", "412"],
    ["#412", "412"],
    ["  #412  ", "412"],
    ["/t/412", "412 via no slug"],
    ["https://projects.fazer.ai/t/412", "412 via no slug"],
    ["http://localhost:3000/t/412?tab=activity#c9", "412 via no slug"],
    ["https://projects.fazer.ai/t/412/", "412 via no slug"],
    ["https://projects.fazer.ai/t/412/edit", "412 via no slug"],
    ["https://projects.fazer.ai/fazer-ai/t/412", "412 via fazer-ai"],
    ["/Org/t/412#c-3", "412 via org"],
    ["#9223372036854775807", "9223372036854775807"],
    ["#9223372036854775808", "none"],
    ["#0", "none"],
    ["0", "none"],
    ["##412", "none"],
    ["#412 relatório", "none"],
    ["relatório 412", "none"],
    ["412a", "none"],
    ["-412", "none"],
    ["https://projects.fazer.ai/p/412", "none"],
    ["https://projects.fazer.ai/org/p/412", "none"],
    ["https://projects.fazer.ai/t/abc", "none"],
    ["https://projects.fazer.ai/a/b/t/412", "none"],
    ["t/412", "none"],
    ["", "none"],
    ["#", "none"],
  ];
  for (const [text, expected] of cases) {
    expect(`${JSON.stringify(text)} -> ${read(text)}`).toBe(
      `${JSON.stringify(text)} -> ${expected}`,
    );
  }
});
