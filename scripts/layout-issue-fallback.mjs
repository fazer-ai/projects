// NOTE: fullstack#708. The reporter of the nightly layout sweep for a report job whose Bun did not install
// (layout-nightly.yml in both flavors, the `report` and `report-gate` jobs). It runs on the Node every
// runner has for its JavaScript actions, with nothing but Node's own modules, and reports only a failure:
// it opens the failure issue, or comments on the open one, the way scripts/lib/layout-issue.ts does for
// a fallback job (no test names, the failed job named), with the same title, labels and marker, so the
// next run of the Bun reporter takes the issue over. A green run has nothing to report here: the sweep
// job closes the issue itself.
import { createHash } from "node:crypto";

const env = process.env;
const api = env.API ?? "";
const repo = env.REPO ?? "";
const token = env.TOKEN ?? "";
const sha = env.GITHUB_SHA ?? "";
if (!api || !repo || !token || !sha) {
  console.error(
    "layout-issue-fallback: API, REPO, TOKEN and GITHUB_SHA are required",
  );
  process.exit(2);
}

const TITLE = "Nightly layout sweep failing on main";
const CI_LABEL = "ci-noturno";
const LABELS = [
  { name: "type/Bug", color: "ee0701", description: "Something is not working" },
  {
    name: CI_LABEL,
    color: "5319e7",
    description:
      "Opened by a nightly CI run on main, closed by the next passing one",
  },
];
const OWNED = /<!-- layout-nightly:[0-9a-f]{64} -->/;
const PAGE = 50;
const PAGES_MAX = 20;
const forgejo = /\/api\/v1\/?$/.test(api);
const reporter = forgejo ? "forgejo-actions" : "github-actions[bot]";
const run = forgejo ? env.GITHUB_RUN_NUMBER : env.GITHUB_RUN_ID;
const runUrl = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${run}`;

const cause =
  env.CHANGES_RESULT === "failure"
    ? "gate"
    : env.LAYOUT_RESULT === "failure"
      ? "layout-job"
      : undefined;
if (!cause) {
  console.log(
    `layout-issue-fallback: nothing to report (changes ${env.CHANGES_RESULT || "?"}, layout ${env.LAYOUT_RESULT || "?"})`,
  );
  process.exit(0);
}

async function call(method, path, body) {
  const res = await fetch(`${api}${path}`, {
    method,
    headers: {
      authorization: `token ${token}`,
      accept: "application/json",
      "content-type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok)
    throw new Error(
      `${method} ${path} answered ${res.status}: ${(await res.text()).slice(0, 300)}`,
    );
  return { body: await res.json(), headers: res.headers };
}

// NOTE: the same paging rule as the Bun reporter: an empty page, or a short one with no `rel="next"`
// link, is the end. Past the cap it answers `capped` instead of reading on.
async function pages(path, found) {
  const sep = path.includes("?") ? "&" : "?";
  for (let page = 1; page <= PAGES_MAX; page++) {
    const res = await call(
      "GET",
      `${path}${sep}per_page=${PAGE}&limit=${PAGE}&page=${page}`,
    );
    // NOTE: a page that is not a list is not an empty one: read as empty, it would say no issue and no
    // earlier report exist, and the step would write twice.
    if (!Array.isArray(res.body))
      throw new Error(`${path} answered something other than a list`);
    const batch = res.body;
    if (found(batch) || batch.length === 0) return "done";
    const next = /<[^>]*>;\s*rel="next"/.test(res.headers.get("link") ?? "");
    if (batch.length < PAGE && !next) return "done";
  }
  return "capped";
}

const repoInfo = (await call("GET", `/repos/${repo}`)).body;
const branch = repoInfo?.default_branch;
if (!branch) throw new Error(`/repos/${repo} names no default branch`);
const tip = (
  await call("GET", `/repos/${repo}/branches/${encodeURIComponent(branch)}`)
).body;
if ((tip?.commit?.id ?? tip?.commit?.sha) !== sha) {
  console.log("layout-issue-fallback: stale (main moved past this run)");
  process.exit(0);
}

// NOTE: the labelled lookup and the read of an issue's comments throw when they reach the cap, as the
// Bun reporter's do: an answer read off part of the list would open a second issue or report a run
// twice. Only the read of all open issues, for one that lost its label, answers none past the cap.
const whole = async (path, found) => {
  if ((await pages(path, found)) === "capped")
    throw new Error(`${path}: more than ${PAGES_MAX} full pages, not read to the end`);
};
const kind = forgejo ? "&type=issues" : "";
const mine = (i) =>
  OWNED.test(i?.body ?? "") && i?.user?.login === reporter && !i?.pull_request;
let open;
const look = (batch) => {
  open = batch.find(mine);
  return Boolean(open);
};
await whole(
  `/repos/${repo}/issues?state=open${kind}&labels=${encodeURIComponent(CI_LABEL)}`,
  look,
);
if (!open && (await pages(`/repos/${repo}/issues?state=open${kind}`, look)) === "capped")
  console.warn(
    `no open ${CI_LABEL} issue, and the open issues are more than the pages read`,
  );

const digest = createHash("sha256").update(`(job) ${cause}`).digest("hex");
const link = `([run](${runUrl}))`;
const why =
  cause === "gate"
    ? "its gate, the `changes` job, failed, so the sweep never started."
    : "the `layout` job failed, and no report of it with a test log reached this issue.";
const body = [
  `The nightly layout sweep failed on main at ${sha} ${link}: ${why}`,
  "",
  "The report job could not install Bun, so this was written by its Node fallback and names no test. The run names the failing step. This issue closes itself on the next passing run.",
  "",
  `<!-- layout-nightly:${digest} -->`,
].join("\n");

// NOTE: labels by name in any case (GitHub refuses a second label that differs only in case), created
// when missing; one that cannot be had is left off with a warning, and the next report adds it.
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
async function labelsFor(names) {
  const known = [];
  const collect = (batch) => {
    known.push(...batch);
    return names.every((name) => known.some((l) => same(l.name ?? "", name)));
  };
  await pages(`/repos/${repo}/labels`, collect).catch((error) =>
    console.warn(`could not list the repository's labels: ${error}`),
  );
  if (forgejo && !collect([]))
    await pages(`/orgs/${repo.split("/")[0]}/labels`, collect).catch(
      () => undefined,
    );
  const out = [];
  for (const wanted of LABELS.filter((l) => names.some((n) => same(n, l.name)))) {
    let label = known.find((l) => same(l.name ?? "", wanted.name));
    if (!label) {
      try {
        label = (
          await call("POST", `/repos/${repo}/labels`, {
            name: wanted.name,
            color: forgejo ? `#${wanted.color}` : wanted.color,
            description: wanted.description,
          })
        ).body;
      } catch (error) {
        console.warn(`could not create the label ${wanted.name}: ${error}`);
        continue;
      }
    }
    out.push(forgejo ? label.id : label.name);
  }
  return out;
}

// NOTE: fullstack#872, as the Bun reporter: a rewritten body names the run that opened the issue on a line of its
// own, so a rerun of that run still finds itself, read back from that line or from the run link of an
// older body.
const OPENER = /^First reported in \[run\]\(([^)\s]+)\)\.$/m;
const RUN_LINK = /\(\[run\]\(([^)\s]+)\)\)/;
const openerOf = (text) => text?.match(OPENER)?.[1] ?? text?.match(RUN_LINK)?.[1];
const withOpener = (text, opener) => {
  const at = text.search(OWNED);
  if (!opener || at < 0) return text;
  return `${text.slice(0, at)}First reported in [run](${opener}).\n\n${text.slice(at)}`;
};
const digestOf = (text) => text?.match(OWNED)?.[0];

async function repairLabels(open) {
  const has = new Set((open.labels ?? []).map((l) => (l?.name ?? "").toLowerCase()));
  const missing = LABELS.map((l) => l.name).filter((n) => !has.has(n.toLowerCase()));
  if (missing.length === 0) return;
  const labels = await labelsFor(missing);
  if (labels.length > 0)
    await call("POST", `/repos/${repo}/issues/${open.number}/labels`, {
      labels,
    }).catch((error) => console.warn(`could not label #${open.number}: ${error}`));
}

if (open) {
  const linked = `](${runUrl})`;
  const inBody = open.body?.includes(linked) ?? false;
  let own;
  let last;
  if (!inBody)
    await whole(`/repos/${repo}/issues/${open.number}/comments`, (batch) => {
      for (const c of batch) {
        const text = c?.body ?? "";
        if (OWNED.test(text)) last = text;
        if (text.includes(linked)) own = text;
      }
      return false;
    });
  // NOTE: fullstack#872. The run check stops a second comment only. The labels are repaired, and when this run's
  // comment is the last report and the body does not follow it, the body patch that failed after it is
  // finished with that comment's own text: the sweep job's comment names the tests, and this body would
  // not.
  if (inBody || own !== undefined) {
    await repairLabels(open);
    if (own !== undefined && own === last) {
      const reported = own.slice(own.indexOf("\n\n") + 2);
      const mark = digestOf(reported);
      if (mark && digestOf(open.body) !== mark) {
        await call("PATCH", `/repos/${repo}/issues/${open.number}`, {
          body: withOpener(reported, openerOf(open.body)),
        });
        console.log(`layout-issue-fallback: #${open.number} already had this run, body repaired`);
        process.exit(0);
      }
    }
    console.log(`layout-issue-fallback: #${open.number} already has this run`);
    process.exit(0);
  }
  // NOTE: as the Bun reporter does: the comment first, then a managed label the issue lacks (the others
  // stay), then the body, rewritten only when the failure changed, so a failed comment never leaves a body
  // that speaks of a failure nobody was told about.
  const changed = digestOf(open.body) !== `<!-- layout-nightly:${digest} -->`;
  await call("POST", `/repos/${repo}/issues/${open.number}/comments`, {
    body: `${changed ? "Still failing, and the failure changed" : "Still failing"}:\n\n${body}`,
  });
  await repairLabels(open);
  if (changed)
    await call("PATCH", `/repos/${repo}/issues/${open.number}`, {
      body: withOpener(body, openerOf(open.body)),
    });
  console.log(`layout-issue-fallback: commented on #${open.number}`);
  process.exit(0);
}

const labels = await labelsFor(LABELS.map((l) => l.name));
const created = (
  await call("POST", `/repos/${repo}/issues`, { title: TITLE, body, labels })
).body;
console.log(`layout-issue-fallback: opened #${created?.number}`);
