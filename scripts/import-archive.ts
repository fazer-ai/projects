#!/usr/bin/env bun
// Import an archive of our own format into an organization, from a shell (docs/portability.md 4.1):
//
//   bun import-archive <file> --org <slug> --as <email> [--without-files]
//   bun import-archive --resume <run id> --org <slug> --as <email>
//
// It creates the run and runs the same parse and apply the jobs run, in this process, and prints the
// plan's refusal or the report. `--as` names who imports: an owner or admin for an organization's
// archive, any member for a personal one, which lands in their own Pessoal. What an unmapped person
// authored is authored by them. `--without-files` leaves the archive's files out, the way past files
// over the organization's storage. `--resume` applies again a run that failed after writing part of its
// apply, which finishes it, and only for the person who started it when it is personal. Like `bun jobs`, this imports the application on
// purpose: it runs where the app runs, with its environment.
import {
  applyImport,
  createFileImport,
  ImportRefusedError,
  parseImport,
  requestApply,
} from "@/api/features/portability/imports.service";
import { runInOrganization } from "@/api/lib/org-context";
import prisma from "@/api/lib/prisma";
import systemPrisma from "@/api/lib/system-prisma";

const USAGE =
  "Usage: bun import-archive <file> --org <slug> --as <email> [--without-files] | --resume <run id> --org <slug> --as <email>";

class UsageError extends Error {}

function parse(argv: string[]) {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    if (arg === "--without-files") {
      flags["without-files"] = "true";
      continue;
    }
    const value = argv[++i];
    if (value === undefined) throw new UsageError(`Missing value for ${arg}.`);
    flags[arg.slice(2)] = value;
  }
  return { positional, flags };
}

async function main(argv: string[]): Promise<number> {
  const { positional, flags } = parse(argv);
  const slug = flags.org;
  const email = flags.as;
  if (!slug || !email) throw new UsageError(USAGE);
  const org = await systemPrisma.organization.findUnique({
    where: { slug },
    select: { id: true },
  });
  if (!org) throw new UsageError(`No organization with the address "${slug}".`);
  const person = await systemPrisma.user.findFirst({
    where: { email: { equals: email.trim().toLowerCase() }, kind: "HUMAN" },
    select: { id: true },
  });
  if (!person) throw new UsageError(`No person with the e-mail ${email}.`);
  let importId: bigint;
  if (flags.resume) {
    if (flags["without-files"])
      throw new UsageError(
        "--without-files is the run's own setting, chosen when it was created; a resumed run keeps it.",
      );
    if (!/^\d+$/.test(flags.resume))
      throw new UsageError("--resume takes a run id.");
    importId = BigInt(flags.resume);
  } else {
    const file = positional[0];
    if (!file || positional.length !== 1) throw new UsageError(USAGE);
    if (!(await Bun.file(file).exists()))
      throw new UsageError(`No file at ${file}.`);
    importId = await createFileImport({
      orgId: org.id,
      userId: person.id,
      archivePath: file,
      inline: true,
      withoutFiles: flags["without-files"] === "true",
    });
    const plan = await runInOrganization(org.id, person.id, () =>
      parseImport(org.id, importId),
    );
    if (!plan || plan.refused) {
      console.error(
        `Import ${importId} refused: ${plan?.refused ? JSON.stringify(plan.refused) : "unreadable archive"}`,
      );
      return 1;
    }
  }
  await requestApply(org.id, importId, person.id, { inline: true });
  const report = await runInOrganization(org.id, person.id, () =>
    applyImport(org.id, importId),
  );
  if (!report) {
    const run = await runInOrganization(org.id, person.id, () =>
      prisma.import.findUnique({
        where: { id: importId },
        select: { status: true, error: true },
      }),
    );
    console.error(
      `Import ${importId} did not apply: ${run?.status ?? "missing"} ${run?.error ?? ""}`.trim(),
    );
    return 1;
  }
  console.log(
    JSON.stringify({ importId: importId.toString(), report }, null, 2),
  );
  return 0;
}

try {
  process.exitCode = await main(Bun.argv.slice(2));
} catch (error) {
  if (error instanceof UsageError) {
    console.error(error.message);
    process.exitCode = 2;
  } else if (error instanceof ImportRefusedError) {
    console.error(
      `Import refused: ${error.code}${error.detail ? ` ${JSON.stringify(error.detail)}` : ""}${error.code === "files_over_quota" ? ". Free storage, or import again with --without-files." : ""}`,
    );
    process.exitCode = 1;
  } else {
    console.error(error);
    process.exitCode = 1;
  }
} finally {
  await prisma.$disconnect();
  await systemPrisma.$disconnect();
}
