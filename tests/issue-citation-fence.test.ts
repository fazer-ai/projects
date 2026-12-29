import { expect, test } from "bun:test";

// NOTE: fazer-ai/projects#1617. The Forgejo server scans every push for client data, and "master"
// followed by four digits reads as the last digits of a card: a comment citing an issue that way made it
// refuse every sync of the Pro (docs/editions.md, section 7.3), with nothing red on main but the mirror.
// An issue of the template is cited as `fullstack#N`, and one of the agents master as `agents#N`.
const CARD_LIKE = "master#[0-9][0-9][0-9][0-9]([^0-9]|$)";
const WHY =
  "The server reads this form as a card number and refuses the push that mirrors the Pro. Cite it as fullstack#N or agents#N.";

test("no tracked file cites an issue in the form the server takes for a card number", async () => {
  const grep = Bun.spawn(["git", "grep", "-nE", CARD_LIKE], {
    cwd: new URL("../", import.meta.url).pathname,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [found, problem] = await Promise.all([
    new Response(grep.stdout).text(),
    new Response(grep.stderr).text(),
  ]);
  expect(problem).toBe("");
  expect(
    found
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(":").slice(0, 2).join(":")),
    WHY,
  ).toEqual([]);
});
