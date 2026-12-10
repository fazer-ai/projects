// NOTE: the link to the run of the current workflow, from the variables both forges export. In the
// template this lives in scripts/lib/audit-issue.ts, beside the scheduled dependency audit this
// project does not run; the nightly layout report (scripts/layout-issue.ts) is its only caller here.
// Forgejo's run page is addressed by the run's number in the repository, GitHub's by its id; the API
// root tells them apart (`/api/v1` is Forgejo's).
export function runUrl(
  api: string,
  env: Record<string, string | undefined>,
): string {
  const run = /\/api\/v1\/?$/.test(api)
    ? env.GITHUB_RUN_NUMBER
    : env.GITHUB_RUN_ID;
  return `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${run}`;
}
