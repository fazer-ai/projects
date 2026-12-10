// NOTE: fazer-ai/projects#648 (docs/organizations.md, section 7.4). The two database roles the
// integration suite runs as, created by `bun db:test:setup`: the app role and the owner of section
// 7.1, under names of their own. A role belongs to the whole server, not to the `_test` database, so
// the production names (`projects_app`, `projects_owner`) would let the setup rewrite the password of
// an application's role on a shared server (Codex r2 on #747). The passwords are fixed on purpose: a
// fixed value lets every worktree on one server share the roles, and the setup refuses to touch a
// role of these names that it did not create (`TEST_ROLE_MARKER`).
export const TEST_ROLES = {
  app: { name: "projects_test_app", password: "projects_test_app" },
  owner: { name: "projects_test_owner", password: "projects_test_owner" },
} as const;

// NOTE: the comment `bun db:test:setup` puts on each role it creates, and reads before altering one.
export const TEST_ROLE_MARKER =
  "created by bun db:test:setup for the integration suite";

// NOTE: the same server and database as the superuser URL the developer configured, logged in as
// one of the roles.
export function urlAsRole(
  url: string,
  role: (typeof TEST_ROLES)[keyof typeof TEST_ROLES],
): string {
  const parsed = new URL(url);
  parsed.username = role.name;
  parsed.password = role.password;
  return parsed.toString();
}
