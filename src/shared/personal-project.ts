// The title every person's private project is created with (fazer-ai/projects#84: it was "Inbox",
// a name now kept for the notification inbox). Stored as is; the web shows it in the reader's
// language while the owner has not renamed it. The kind stays `PERSONAL` in the schema.
export const PERSONAL_PROJECT_TITLE = "Pessoal";

export function isDefaultPersonalTitle(project: {
  kind: string;
  title: string;
}): boolean {
  return (
    project.kind === "PERSONAL" && project.title === PERSONAL_PROJECT_TITLE
  );
}
