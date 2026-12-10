import { type Dirent, promises as fs } from "node:fs";
import path from "node:path";

import { name, repository } from "@/../package.json";
import {
  ACCEPT_FLAG,
  fetchTemplateBacklog,
  formatBacklog,
  parseTemplateRepo,
  partitionBacklog,
  templateWebUrl,
} from "./lib/template-backlog";

const ROOT = process.cwd();
const REPO_NAME = path.basename(ROOT);

const SNAKE_REPO_NAME = REPO_NAME.replace(/-/g, "_");

// NOTE: Order matters: longer/more specific markers must come first so they
// match before the general project-name substitution overwrites their prefix.
const SUBSTITUTIONS: [string, string][] = [
  // Postgres database identifiers (snake_case, must be valid postgres
  // identifiers). Without these, the general project-name substitution below
  // would produce `my-app_db` for a repo whose directory name has dashes.
  [`${name}_db`, `${SNAKE_REPO_NAME}_db`],
  [`${name}_test`, `${SNAKE_REPO_NAME}_test`],
  // Auth cookie name prefix (snake_case). Unique per project so two
  // template-derived apps served from the same host (e.g. different ports on
  // localhost during dev) don't share the `*_auth_token` cookie — cookies are
  // scoped by host, not port, so a shared name lets each app overwrite and then
  // reject the other's session token, producing sporadic logouts.
  [`${name}_auth_token`, `${SNAKE_REPO_NAME}_auth_token`],
  [`${name}_session`, `${SNAKE_REPO_NAME}_session`],
  // Environment variable prefix (SCREAMING_SNAKE_CASE)
  [
    `SERVICE_URL_${name.toUpperCase().replace(/-/g, "_")}`,
    `SERVICE_URL_${SNAKE_REPO_NAME.toUpperCase()}`,
  ],
  // Package name and general project name
  [name, REPO_NAME],
];

const IGNORES = new Set([
  "node_modules",
  ".git",
  ".venv",
  "dist",
  "build",
  "tmp",
  "logs",
  "public",
  ".next",
  "out",
]);

// NOTE: public/ is skipped as a whole (it holds binaries and copied vendor assets), but these two
// carry the app's name where the OS shows it once installed: the manifest's name/short_name and
// the iOS home-screen title. See docs/pwa.md.
const INCLUDED_DESPITE_IGNORE = [
  path.join(ROOT, "public", "manifest.webmanifest"),
  path.join(ROOT, "public", "index.html"),
];

async function walk(dir: string): Promise<string[]> {
  let results: string[] = [];
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const e of entries) {
    if (IGNORES.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      results = results.concat(await walk(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

// NOTE: runs BEFORE anything is renamed, while `repository.url` in package.json
// still names the template this checkout was cut from. A derived project
// inherits every issue the template has not fixed and every Dependabot PR it
// has not merged, and right now, one commit in, fixing upstream and re-creating
// the repo is cheap; later it is a hand-port into every derived project. A
// network failure warns and continues: an offline bootstrap must still work.
async function checkTemplateBacklog() {
  const template = parseTemplateRepo(repository?.url);
  if (!template) return;
  const repo = template.slug;
  let partition: ReturnType<typeof partitionBacklog>;
  try {
    partition = partitionBacklog(await fetchTemplateBacklog(template));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(
      `Could not check ${repo} for open issues and PRs (${reason}); continuing without the check.`,
    );
    return;
  }
  console.log(formatBacklog(repo, partition));
  if (partition.blocking.length === 0) return;
  if (process.argv.includes(ACCEPT_FLAG)) {
    console.warn(`Continuing anyway because ${ACCEPT_FLAG} was passed.`);
    return;
  }
  console.error(
    [
      "",
      `Resolve them in ${repo} first (merge the PRs, fix or defer the issues), then bring this checkout back in line with the template:`,
      `  git remote add template ${templateWebUrl(template)}.git && git fetch template`,
      "  git reset --hard template/main   # this repo is one commit old, nothing is lost",
      `Or accept the backlog knowingly: bun setup ${ACCEPT_FLAG}`,
    ].join("\n"),
  );
  process.exit(1);
}

async function main() {
  if (name === REPO_NAME) {
    console.log(
      `package.json already names this project "${name}"; nothing to rename.`,
    );
    return;
  }
  await checkTemplateBacklog();
  const files = [...(await walk(ROOT)), ...INCLUDED_DESPITE_IGNORE];
  let fileCount = 0;
  let replaceCount = 0;
  for (const file of files) {
    const rel = path.relative(ROOT, file);
    try {
      let content = await fs.readFile(file, "utf8");
      let modified = false;

      for (const [search, replace] of SUBSTITUTIONS) {
        if (content.includes(search)) {
          const occurrences = (content.match(new RegExp(search, "g")) || [])
            .length;
          content = content.split(search).join(replace);
          replaceCount += occurrences;
          modified = true;
        }
      }

      if (modified) {
        await fs.writeFile(file, content, "utf8");
        console.log(`Updated: ${rel}`);
        fileCount++;
      }
    } catch {
      // skip binary/unreadable files
    }
  }

  console.log(
    `Done — modified ${fileCount} file(s), replaced ${replaceCount} occurrence(s).`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
