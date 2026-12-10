import { Type } from "@sinclair/typebox";
import { defineTool } from "@/api/features/mcp/tools/define";
import {
  applyImportRun,
  authorizeExportStart,
  getImport,
  ImportForbiddenError,
  listImports,
  mapImportPeople,
  openRun,
  startImportFromExport,
} from "@/api/features/portability/imports.api";
import { ImportRefusedError } from "@/api/features/portability/imports.service";
import {
  requestUndo,
  undoPreview,
} from "@/api/features/portability/imports.undo";
import {
  beginUpload,
  completeUpload,
  startUploadImport,
} from "@/api/features/portability/imports.upload";

// NOTE: fazer-ai/projects#969 (docs/portability.md 10.3). The minimum of the import over MCP, the same
// service as `/api/v1/imports`: read a run, list the runs, and apply one (or apply again one whose apply
// failed). fazer-ai/projects#949 adds the rest of 10.3: start (from an export or for an upload), the
// upload's begin and complete, the people mapped by hand and the undo. The same rule as REST: an organization's run needs the admin view, a personal one is its person's alone,
// and anything else is not_found.

const IMPORT_NOTE =
  "status goes UPLOADING (an archive still to send), PARSING, REVIEW (the plan is ready), APPLYING, then DONE with report, or FAILED with error (a run that failed during its apply is applied again to finish it), or CANCELED; a run that wrote anything can be undone with import_undo and ends UNDONE. plan.people lists each person of the archive with the member they are here (userId) and how (matchedBy: email, hand or null); plan.losses and report.losses say what does not come in, each with its sourceRef.";

const ImportIdArg = Type.String({
  minLength: 1,
  maxLength: 30,
  description: "The run's id, as import_list returned it.",
});

const IMPORT_GET = defineTool({
  name: "import_get",
  description: `One import run with its plan and, once applied, its report. Someone else's personal run, or an organization's without the admin scope, is not_found. ${IMPORT_NOTE}`,
  mode: "read",
  scope: () => null,
  input: Type.Object(
    { importId: ImportIdArg },
    { additionalProperties: false },
  ),
  handler: async (args, { principal }) => getImport(principal, args.importId),
});

const IMPORT_LIST = defineTool({
  name: "import_list",
  description: `The last 50 import runs you may open, newest first: { data }. Your owner's personal ones with the write scope, and the organization's with the admin scope. ${IMPORT_NOTE}`,
  mode: "read",
  scope: () => null,
  input: Type.Object({}, { additionalProperties: false }),
  handler: async (_args, { principal }) => ({
    data: await listImports(principal),
  }),
});

const IMPORT_APPLY = defineTool({
  name: "import_apply",
  description: `Applies an import run in REVIEW, with the people as its plan maps them, or applies again one whose apply failed, which finishes it (every write is create-or-skip). The writing is a job: the answer is the run, APPLYING; poll import_get while it is APPLYING. It ends DONE or FAILED, or back in REVIEW with the error mapping_stale when a member it maps someone to left before it started: map that person again (PUT /api/v1/imports/{id}/mapping) and apply again. One run applies per organization at a time (conflict). parentId (an organization's run only, a project's number) files the archive's root projects under that shared project instead of the root; it is frozen at the run's first write, so a resume keeps it and one naming another parent is refused (conflict), and a parent sent to the trash before the apply starts sends the run back to REVIEW with the error parent_gone. Needs confirm: true. ${IMPORT_NOTE}`,
  mode: "write",
  scope: () => null,
  requiresConfirm: {
    undo: "import_undo undoes the whole run: its tasks go to the trash for 30 days and its files for 7, while its projects, comments, saved views, links and reminders are removed for good.",
  },
  input: Type.Object(
    {
      importId: ImportIdArg,
      parentId: Type.Optional(
        Type.Union([Type.String({ maxLength: 40 }), Type.Null()]),
      ),
    },
    { additionalProperties: false },
  ),
  prepare: async (args, { principal }) => {
    await openRun(principal, args.importId, { change: true });
    return null;
  },
  handler: async (args, { principal }) =>
    applyImportRun(principal, args.importId, { parentId: args.parentId }),
});

const IMPORT_START = defineTool({
  name: "import_start",
  description: `Starts an import of our own format. With exportId, from an export of this organization that is READY and that you may download: the archive is read in the same call, so the answer is the run in REVIEW with its plan, or FAILED with the refusal. With upload: true, a run UPLOADING for an archive you send with import_upload_begin, the PUT it answers and import_upload_complete. An organization's archive needs the admin scope (an owner or admin behind the key); a personal one is imported into your owner's Pessoal with write. withoutFiles imports the rows without the archive's files. ${IMPORT_NOTE}`,
  mode: "write",
  scope: () => null,
  input: Type.Object(
    {
      exportId: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 30,
          description: "The export's id.",
        }),
      ),
      upload: Type.Optional(
        Type.Literal(true, { description: "A run for an archive you upload." }),
      ),
      withoutFiles: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  // NOTE: authorized on every call, a replay included, and the copy and the parse run in `stage`, out
  // of the ledger's transaction (Codex r1 on #977).
  prepare: async (args, { principal }) => {
    if (args.upload === true && args.exportId === undefined) {
      if (!principal.scopes.includes("write"))
        throw new ImportForbiddenError("personal");
      return null;
    }
    if (args.exportId === undefined || args.upload !== undefined)
      throw new ImportRefusedError("export_not_found");
    await authorizeExportStart(principal, { exportId: args.exportId });
    return null;
  },
  stage: async (args, { principal }) => {
    if (args.upload === true && args.exportId === undefined)
      return startUploadImport(principal, { withoutFiles: args.withoutFiles });
    return startImportFromExport(principal, {
      exportId: args.exportId as string,
      withoutFiles: args.withoutFiles,
    });
  },
  handler: async (_args, { staged }) => staged as object,
});

const IMPORT_UPLOAD_BEGIN = defineTool({
  name: "import_upload_begin",
  description:
    "For a run UPLOADING: where to PUT the archive ({ run, upload: { url, method, headers, expiresAt } }), signed for its size in bytes (and its sha256, hex, when given), up to 5 GB and the import's archive bound. Send exactly those headers and that many bytes; with a bucket the URL needs no credential, without one it is this app's PUT /api/v1/imports/{id}/upload with yours. Then call import_upload_complete.",
  mode: "write",
  scope: () => null,
  input: Type.Object(
    {
      importId: ImportIdArg,
      size: Type.Integer({ minimum: 1 }),
      sha256: Type.Optional(Type.String({ pattern: "^[0-9a-f]{64}$" })),
    },
    { additionalProperties: false },
  ),
  prepare: async (args, { principal }) => {
    await openRun(principal, args.importId, { change: true });
    return null;
  },
  // NOTE: out of the ledger's transaction, as the service writes through its own client (Codex r2 on
  // #977).
  stage: async (args, { principal }) =>
    beginUpload(principal, args.importId, {
      size: args.size,
      sha256: args.sha256 ?? null,
    }),
  handler: async (_args, { staged }) => staged as object,
});

const IMPORT_UPLOAD_COMPLETE = defineTool({
  name: "import_upload_complete",
  description: `The archive is up: it is checked against what import_upload_begin declared and read in the same call, so the answer is the run in REVIEW with its plan, or FAILED with the refusal. ${IMPORT_NOTE}`,
  mode: "write",
  scope: () => null,
  input: Type.Object(
    { importId: ImportIdArg },
    { additionalProperties: false },
  ),
  prepare: async (args, { principal }) => {
    await openRun(principal, args.importId, { change: true });
    return null;
  },
  stage: async (args, { principal }) =>
    completeUpload(principal, args.importId),
  handler: async (_args, { staged }) => staged as object,
});

const IMPORT_MAPPING_SET = defineTool({
  name: "import_mapping_set",
  description: `Maps people of the archive by hand, only while the run is in REVIEW: people maps a person (plan.people[].sourceId, a human; an agent follows its owner) to an active human member (a user id) or to nobody (null), adding to the mapping already made. The answer is the run with its new plan, which import_apply follows as it is. ${IMPORT_NOTE}`,
  mode: "write",
  scope: () => null,
  input: Type.Object(
    {
      importId: ImportIdArg,
      people: Type.Record(
        Type.String({ maxLength: 64 }),
        Type.Union([Type.String({ maxLength: 30 }), Type.Null()]),
      ),
    },
    { additionalProperties: false },
  ),
  prepare: async (args, { principal }) => {
    await openRun(principal, args.importId, { change: true });
    return null;
  },
  stage: async (args, { principal }) =>
    mapImportPeople(principal, args.importId, args.people),
  handler: async (_args, { staged }) => staged as object,
});

const IMPORT_UNDO = defineTool({
  name: "import_undo",
  description: `Undoes a run DONE, or FAILED during its apply: every row it wrote goes through its own soft removal (tasks to the trash for 30 days, files removed with 7 days to restore, projects, comments and saved views removed with no way back, an open review it opened cancelled, links and reminders deleted, labels and workflows nothing uses removed), only where the run's view reaches it now; nothing is purged. What was added here on top of an imported project or task goes to the trash with it: read it first with import_undo_preview. The undo is a job: the answer is the run; poll import_get until UNDONE, with report.undo saying what was removed and what was left. It may be asked within 2 days of the apply's end (the run's undoUntil); past it, it and import_undo_preview are refused with the code undo_expired, while an undo asked in time and paused goes on. Needs confirm: true. ${IMPORT_NOTE}`,
  mode: "write",
  scope: () => null,
  requiresConfirm: {
    undo: "Only the tasks (30 days, one at a time, into another project once theirs is gone) and the files (7 days) come back; the projects, comments, saved views, links and reminders it removes do not, and the run stays UNDONE.",
  },
  input: Type.Object(
    {
      importId: ImportIdArg,
      seenFinishedAt: Type.Optional(
        Type.String({
          maxLength: 40,
          description:
            "The run's finishedAt as import_undo_preview read it. When sent, a run that finished again since is refused (undo_preview_stale): read the preview again.",
        }),
      ),
    },
    { additionalProperties: false },
  ),
  prepare: async (args, { principal }) => {
    await openRun(principal, args.importId, { change: true });
    return null;
  },
  // NOTE: out of the ledger's transaction, as the service writes through its own client (Codex r3 on
  // #977).
  stage: async (args, { principal }) =>
    requestUndo(principal, args.importId, args.seenFinishedAt),
  handler: async (_args, { staged }) => staged as object,
});

const IMPORT_UNDO_PREVIEW = defineTool({
  name: "import_undo_preview",
  description:
    "What import_undo would remove ({ items } per kind of row) and what was added here on top of the run that goes to the trash with it ({ added }: tasks created in an imported project, comments on an imported task). Only for a run DONE, or FAILED during its apply.",
  mode: "read",
  scope: () => null,
  input: Type.Object(
    { importId: ImportIdArg },
    { additionalProperties: false },
  ),
  handler: async (args, { principal }) => undoPreview(principal, args.importId),
});

export const IMPORT_TOOLS = [
  IMPORT_GET,
  IMPORT_LIST,
  IMPORT_START,
  IMPORT_UPLOAD_BEGIN,
  IMPORT_UPLOAD_COMPLETE,
  IMPORT_MAPPING_SET,
  IMPORT_APPLY,
  IMPORT_UNDO_PREVIEW,
  IMPORT_UNDO,
];
