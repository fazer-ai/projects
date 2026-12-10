// NOTE: the PATCH of a triage save carries only the fields the admin changed against the values the
// form loaded, so a save of the note alone never writes back a status or a version that another admin
// or an MCP client changed since (the service keeps a field left out as it is, docs/bug-reports.md).

export function triagePatch<S extends string>(
  loaded: {
    status: S;
    internalNote: string | null;
    issueUrl: string | null;
    resolvedVersion: string | null;
  },
  values: {
    status: S;
    internalNote: string;
    issueUrl: string;
    resolvedVersion: string;
  },
): Partial<{
  status: S;
  internalNote: string;
  issueUrl: string;
  resolvedVersion: string;
}> {
  const out: Partial<{
    status: S;
    internalNote: string;
    issueUrl: string;
    resolvedVersion: string;
  }> = {};
  if (values.status !== loaded.status) out.status = values.status;
  if (values.internalNote !== (loaded.internalNote ?? "")) {
    out.internalNote = values.internalNote;
  }
  if (values.issueUrl !== (loaded.issueUrl ?? ""))
    out.issueUrl = values.issueUrl;
  if (values.resolvedVersion !== (loaded.resolvedVersion ?? "")) {
    out.resolvedVersion = values.resolvedVersion;
  }
  return out;
}
