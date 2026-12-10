#!/usr/bin/env bun
// NOTE: runs a test command and fails it loudly, naming the file it was in, when its memory passes
// a ceiling, instead of letting it grow until the machine gives out. On a CI runner that is what
// happened (fazer-ai/projects#118): one test file reached 10 GB, the runner was shut down with
// "runner has received a shutdown signal" and no test output, and nothing said which file it was.
// It samples the command's resident memory, prints the peak when the command ends, and passes the
// command's own exit code through.
//
//   bun scripts/test-memory-guard.ts bun test ...        (TEST_RSS_LIMIT_MB, default 3072)

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const DEFAULT_LIMIT_MB = 3072;
const SAMPLE_MS = 100;

export function limitMb(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_LIMIT_MB;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0)
    throw new Error(
      `TEST_RSS_LIMIT_MB must be a positive whole number of megabytes, got "${raw}"`,
    );
  return value;
}

const PS = ["ps", "-A", "-o", "pgid=,rss="];

// NOTE: the resident memory of the command's process group, in megabytes: `bun test` runs in one
// process, but a test can start others (Bun subprocesses, a shell), and one whose parent already
// died is reparented yet stays in the group. `ps` failing (missing, not allowed, a non-zero exit)
// throws: a guard that cannot measure must not go on as if the command used nothing.
async function groupRssMb(group: number, ps: string[]): Promise<number> {
  const proc = Bun.spawn(ps, { stdout: "pipe", stderr: "pipe" });
  const [text, error, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0)
    throw new Error(
      `\`${ps.join(" ")}\` exited with ${code}${error.trim() ? `: ${error.trim()}` : ""}`,
    );
  let total = 0;
  for (const line of text.split("\n")) {
    const [pgid, kb] = line.trim().split(/\s+/).map(Number);
    if (pgid === group && kb !== undefined && !Number.isNaN(kb)) total += kb;
  }
  return Math.round(total / 1024);
}

// NOTE: every process of the group, the command's own descendants included. A group that is gone
// is fine, and so is one left with only processes already killed and not yet reaped, which macOS
// answers with EPERM.
function killGroup(group: number, signal: NodeJS.Signals) {
  try {
    process.kill(-group, signal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
}

// NOTE: where the command's output and the guard's own verdict go. The CLI writes to its own
// stdout/stderr; the guard's tests capture both, so a green suite never prints a line shaped like a
// real trip (verifier on #119).
export interface GuardOutput {
  stdout: (chunk: Uint8Array) => void;
  stderr: (chunk: Uint8Array) => void;
  report: (line: string) => void;
}

const PROCESS_OUTPUT: GuardOutput = {
  stdout: (chunk) => process.stdout.write(chunk),
  stderr: (chunk) => process.stderr.write(chunk),
  report: (line) => console.error(line),
};

async function pipe(
  stream: ReadableStream<Uint8Array>,
  write: (chunk: Uint8Array) => void,
) {
  for await (const chunk of stream) write(chunk);
}

// NOTE: piped, `bun test` prints a file's results only once the file ends, and Bun 1.4.2 prints no
// header at all for a file that passed silently, so the output cannot say which file was running
// (the verifier's balloon file in the middle of the suite was never named). The preload
// `tests/test-progress.ts` writes each test file's path to TEST_PROGRESS_FILE as Bun loads it, so
// the last path there is the file that was running when the guard stopped the command.
async function where(progressFile: string): Promise<string> {
  const file = Bun.file(progressFile);
  const current = (await file.exists()) ? (await file.text()).trim() : "";
  if (current === "")
    return "No test file had started (TEST_PROGRESS_FILE is written by tests/test-progress.ts).";
  const relative = path.relative(process.cwd(), current);
  return `It happened in ${relative.startsWith("..") ? current : relative}, the test file running at the time.`;
}

export async function guard(
  command: string[],
  limit: number,
  {
    ps = PS,
    output = PROCESS_OUTPUT,
  }: { ps?: string[]; output?: GuardOutput } = {},
): Promise<number> {
  const progressDir = mkdtempSync(path.join(tmpdir(), "test-memory-guard-"));
  const progressFile = path.join(progressDir, "progress");
  // NOTE: in a process group of its own, so the guard can stop the whole tree at once: killing the
  // root alone left a subprocess that was allocating alive, and one holding the inherited output
  // kept the pipes below open with no diagnosis printed (Codex r1 on #119).
  const child = Bun.spawn(command, {
    env: { ...process.env, TEST_PROGRESS_FILE: progressFile },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "inherit",
    detached: true,
  });
  const forward = (signal: NodeJS.Signals) => () =>
    killGroup(child.pid, signal);
  const onInt = forward("SIGINT");
  const onTerm = forward("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  let peak = 0;
  let over: number | null = null;
  let unmeasured: string | null = null;
  // NOTE: the sample in flight, awaited before the verdict: a command that ends while one is still
  // running would otherwise be judged without it, and a failed or over-limit sample would pass as
  // success (Codex r2 on #119).
  let inFlight: Promise<void> | null = null;
  const sample = async () => {
    try {
      const now = await groupRssMb(child.pid, ps);
      peak = Math.max(peak, now);
      if (now > limit) {
        over = now;
        killGroup(child.pid, "SIGKILL");
      }
    } catch (error) {
      unmeasured = error instanceof Error ? error.message : String(error);
      killGroup(child.pid, "SIGKILL");
    } finally {
      inFlight = null;
    }
  };
  const sampler = setInterval(() => {
    if (inFlight !== null || over !== null || unmeasured !== null) return;
    inFlight = sample();
  }, SAMPLE_MS);
  // NOTE: read while it runs, or a command with a lot to print blocks on a full pipe.
  const streams = Promise.all([
    pipe(child.stdout, output.stdout),
    pipe(child.stderr, output.stderr),
  ]);
  const code = await child.exited;
  clearInterval(sampler);
  // NOTE: what the command left running after it ended would hold the pipes open forever.
  killGroup(child.pid, "SIGKILL");
  await streams;
  await inFlight;
  process.off("SIGINT", onInt);
  process.off("SIGTERM", onTerm);
  const running = await where(progressFile);
  rmSync(progressDir, { recursive: true, force: true });
  const name = command.join(" ");
  if (unmeasured !== null) {
    output.report(
      `\ntest memory guard: could not measure \`${name}\` (${unmeasured}), so it was stopped: running it without its memory ceiling is what took the runner down in fazer-ai/projects#118. ${running}`,
    );
    return 2;
  }
  if (over !== null) {
    output.report(
      `\ntest memory guard: \`${name}\` reached ${over} MB of resident memory, past the ${limit} MB limit (TEST_RSS_LIMIT_MB). ${running} Stopped it here rather than let it take the machine down; see fazer-ai/projects#118.`,
    );
    return 1;
  }
  output.report(
    peak === 0
      ? `test memory guard: \`${name}\` finished before its memory was first sampled (limit ${limit} MB).`
      : `test memory guard: \`${name}\` peaked at ${peak} MB of resident memory (limit ${limit} MB).`,
  );
  return code;
}

if (import.meta.main) {
  const command = process.argv.slice(2);
  if (command.length === 0) {
    console.error(
      "usage: bun scripts/test-memory-guard.ts <command> [args...]",
    );
    process.exit(2);
  }
  process.exit(await guard(command, limitMb(process.env.TEST_RSS_LIMIT_MB)));
}
