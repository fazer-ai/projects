import { describe, expect, test } from "bun:test";
import {
  defaultResumeTemplate,
  isAbsoluteDirectory,
  platformOfUserAgent,
  renderResumeCommand,
  resumeTemplateFor,
  resumeTemplateProblem,
  shellQuote,
  templateForPlatform,
} from "@/shared/agent-sessions";

// NOTE: fazer-ai/projects#1033. The command the task's "Copy" button copies and the CLI runs.

describe("the resume command", () => {
  test("enters the session's directory first and runs the client only when that worked", () => {
    // NOTE: both clients resume by id from anywhere but keep working in the CURRENT directory.
    expect(defaultResumeTemplate("claude-code", "posix")).toBe(
      "cd {cwd} && claude --resume {id}",
    );
    expect(defaultResumeTemplate("codex", "posix")).toBe(
      "cd {cwd} && codex resume {id}",
    );
    // NOTE: Windows PowerShell 5.1 has no `&&`, and its `;` would run the client after a failed
    // Set-Location; `-PassThru` answers nothing on failure, so the `if` skips the client.
    expect(defaultResumeTemplate("claude-code", "windows")).toBe(
      "if (Set-Location -LiteralPath {cwd} -PassThru -ErrorAction SilentlyContinue) { claude --resume {id} }",
    );
    // NOTE: a client with no default has no command: its id is copied as data (Codex r2 on #1037).
    expect(defaultResumeTemplate("cursor", "posix")).toBeNull();
  });

  test("the person's own template wins, and `*` covers only clients with no default", () => {
    const saved = { "claude-code": "cr {id}", "*": "open {id}" };
    expect(resumeTemplateFor("claude-code", saved, "posix")).toBe("cr {id}");
    expect(resumeTemplateFor("cursor", saved, "posix")).toBe("open {id}");
    expect(resumeTemplateFor("codex", saved, "posix")).toBe(
      "cd {cwd} && codex resume {id}",
    );
  });

  test("a client named like an Object property is still a client with no template", () => {
    // NOTE: Codex r1 on #1037: `saved.constructor` is inherited, and rendering it threw.
    for (const client of ["constructor", "tostring", "__proto__"]) {
      expect(resumeTemplateFor(client, {}, "posix")).toBeNull();
    }
  });

  test("fills every {id} and {cwd}, and a session with no directory runs where it is", () => {
    expect(
      renderResumeCommand(
        "cd {cwd} && x {id} --again {id}",
        { sessionId: "abc", cwd: "/home/ana/my site" },
        "posix",
      ),
    ).toBe("cd '/home/ana/my site' && x abc --again abc");
    expect(
      renderResumeCommand(
        "cd {cwd} && x {id}",
        { sessionId: "abc", cwd: null },
        "posix",
      ),
    ).toBe("x abc");
    // NOTE: fazer-ai/projects#1042: with no directory the wrapper that enters it goes, and any other
    // `{cwd}` is the current one.
    expect(
      renderResumeCommand(
        "if (Set-Location -LiteralPath {cwd} -PassThru -ErrorAction SilentlyContinue) { x {id} }",
        { sessionId: "abc", cwd: null },
        "windows",
      ),
    ).toBe("x abc");
    expect(
      renderResumeCommand(
        "x {id} --dir {cwd}",
        { sessionId: "abc", cwd: null },
        "posix",
      ),
    ).toBe("x abc --dir .");
  });

  test("an agent's directory reaches the shell as text, never as syntax", () => {
    // NOTE: Codex r1 on #1037. The directory comes from an agent, the person runs the command.
    expect(
      renderResumeCommand(
        "cd {cwd} && c {id}",
        { sessionId: "abc", cwd: '/tmp/$(touch pwned)/`id`/"q\'"' },
        "posix",
      ),
    ).toBe("cd '/tmp/$(touch pwned)/`id`/\"q'\\''\"' && c abc");
    expect(
      renderResumeCommand(
        "if (Set-Location -LiteralPath {cwd} -PassThru -ErrorAction SilentlyContinue) { c {id} }",
        { sessionId: "abc", cwd: "C:\\work\\[v2] it\u2019s" },
        "windows",
      ),
    ).toBe(
      "if (Set-Location -LiteralPath 'C:\\work\\[v2] it\u2019\u2019s' -PassThru -ErrorAction SilentlyContinue) { c abc }",
    );
  });

  test("an id out of shape renders no command at all", () => {
    // NOTE: Codex r2 on #1037: quoting keeps `-rf` or `--help` a word that starts with a dash, and a
    // client reads it as an option. The server never stores such an id; this is the second fence.
    for (const sessionId of ["--help", "-rf", "x;y", "a b", "$(id)", ""]) {
      expect(
        renderResumeCommand("c {id}", { sessionId, cwd: null }, "posix"),
      ).toBeNull();
    }
  });

  test("a template is [cd {cwd} &&] then one command of the person's own, nothing else", () => {
    // NOTE: Codex r2 to r5 on #1037: a fixed shape, nothing about the shell inferred.
    for (const template of [
      "cr {id}",
      `cd "{cwd}" && cr '{id}'`,
      "cd {cwd} && c --resume {id}",
      "if (Set-Location -LiteralPath {cwd} -PassThru -ErrorAction SilentlyContinue) { cr {id} }",
      "C:\\tools\\cr.exe --resume {id}",
      "~/bin/cr {id} {cwd}",
      "cr --dir {cwd} {id}",
    ]) {
      expect(resumeTemplateProblem(template)).toBeNull();
    }
    // NOTE: both defaults pass as the constants they are.
    for (const platform of ["posix", "windows"] as const) {
      for (const client of ["claude-code", "codex"]) {
        const template = defaultResumeTemplate(client, platform) as string;
        expect(resumeTemplateProblem(template)).toBeNull();
      }
    }
    expect(resumeTemplateProblem("c --resume")).toBe("resume_template_id");
    for (const template of [
      "{id}",
      "{cwd} {id}",
      'launcher "session:{id}"',
      'launcher "open {cwd} here" {id}',
      "c `echo {cwd}` {id}",
      "c $(echo {cwd} ) {id}",
      "c --dir={cwd} {id}",
      "c {id}x",
      'c "{cwd}/sub" {id}',
      "cd /x && {id}",
      "cd {cwd} && {id}",
      "true ; {id}",
      "cd {cwd}; c {id}",
      "c {id} | sh",
      "c {id} > /tmp/x",
      "c {id} && x",
      "A=1 {id}",
      "A=1 cr {id}",
      "env A=1 {id}",
      "exec {id}",
      // NOTE: Codex r5 on #1037: reserved words and wrappers with option operands.
      "if true ; then {id} ; fi",
      "if cr {id}",
      "then {id}",
      "sudo {id}",
      "sudo -u me {id}",
      "sudo -u me cr {id}",
      // NOTE: Codex r6 on #1037: a wrapper by path, zsh's precommand modifiers, a shell, and
      // PowerShell's `;`, which runs the command after a failed Set-Location.
      "/usr/bin/env {id}",
      "/usr/bin/sudo {id}",
      "C:\\Windows\\System32\\cmd.exe /c {id}",
      "noglob {id}",
      "nocorrect {id}",
      "- {id}",
      "sh -c {id}",
      "Set-Location -LiteralPath {cwd} ; cr {id}",
      "if (Set-Location -LiteralPath {cwd} -PassThru -ErrorAction SilentlyContinue) { sudo {id} }",
      "cr x\n{id}",
    ]) {
      expect(resumeTemplateProblem(template)).toBe("resume_template_position");
      expect(
        renderResumeCommand(template, { sessionId: "abc", cwd: "/w" }, "posix"),
      ).toBeNull();
    }
  });

  test("a backslash is a path on Windows and an escape on POSIX", () => {
    // NOTE: Codex r7 on #1037: `s\\h` is `sh` to a POSIX shell.
    const template = "C:\\tools\\cr.exe {id}";
    expect(resumeTemplateProblem(template)).toBeNull();
    expect(
      renderResumeCommand(template, { sessionId: "abc", cwd: null }, "windows"),
    ).toBe("C:\\tools\\cr.exe abc");
    for (const posix of [template, "s\\h -c {id}", "cr {id} x\\"]) {
      expect(resumeTemplateProblem(posix, "posix")).toBe(
        "resume_template_position",
      );
      expect(
        renderResumeCommand(posix, { sessionId: "abc", cwd: null }, "posix"),
      ).toBeNull();
    }
  });

  test("a template saved with one shell's wrapper copies with the other's on the other platform", () => {
    // NOTE: Codex r9 on #1037: `&&` is not PowerShell 5.1's, and `if (Set-Location ...)` is not
    // a POSIX shell's.
    const posix = "cd {cwd} && cr --resume {id}";
    const windows =
      "if (Set-Location -LiteralPath {cwd} -PassThru -ErrorAction SilentlyContinue) { cr --resume {id} }";
    expect(templateForPlatform(posix, "windows")).toBe(windows);
    expect(templateForPlatform(windows, "posix")).toBe(posix);
    expect(templateForPlatform(posix, "posix")).toBe(posix);
    expect(templateForPlatform(windows, "windows")).toBe(windows);
    expect(templateForPlatform("cr {id}", "windows")).toBe("cr {id}");
    expect(templateForPlatform(`cd "{cwd}" && cr {id}`, "windows")).toBe(
      "if (Set-Location -LiteralPath {cwd} -PassThru -ErrorAction SilentlyContinue) { cr {id} }",
    );
    const session = { sessionId: "abc", cwd: "C:\\work\\my site" };
    expect(renderResumeCommand(posix, session, "windows")).toBe(
      "if (Set-Location -LiteralPath 'C:\\work\\my site' -PassThru -ErrorAction SilentlyContinue) { cr --resume abc }",
    );
    expect(
      renderResumeCommand(
        windows,
        { sessionId: "abc", cwd: "/w/a b" },
        "posix",
      ),
    ).toBe("cd '/w/a b' && cr --resume abc");
    // NOTE: the POSIX default, saved by hand as is, copies with the Windows wrapper there too.
    const fallback = defaultResumeTemplate("claude-code", "posix") as string;
    expect(
      renderResumeCommand(fallback, { sessionId: "abc", cwd: null }, "windows"),
    ).toBe("claude --resume abc");
  });

  test("a placeholder the person quoted takes the value's quotes, not both", () => {
    expect(
      renderResumeCommand(
        `cd "{cwd}" && cr '{id}'`,
        { sessionId: "abc", cwd: "/a b" },
        "posix",
      ),
    ).toBe("cd '/a b' && cr abc");
  });

  test("fills in one pass: a directory that reads like a placeholder stays as it is", () => {
    expect(
      renderResumeCommand(
        "cd {cwd} && c {id}",
        { sessionId: "abc", cwd: "/w/{id}" },
        "posix",
      ),
    ).toBe("cd '/w/{id}' && c abc");
  });

  test("a plain word is left unquoted on both shells, and a leading dash is quoted", () => {
    expect(shellQuote("5d2dafb1-a66e-4194-9662-bd4121918f59", "posix")).toBe(
      "5d2dafb1-a66e-4194-9662-bd4121918f59",
    );
    expect(shellQuote("C:\\work\\site", "windows")).toBe("C:\\work\\site");
    expect(shellQuote("", "posix")).toBe("''");
    expect(shellQuote("-x", "posix")).toBe("'-x'");
  });

  test("a stored directory is absolute, so never an option", () => {
    for (const cwd of ["/home/a", "C:\\work", "c:/work", "\\\\host\\share"]) {
      expect(isAbsoluteDirectory(cwd)).toBe(true);
    }
    for (const cwd of ["-rf", "work/site", "~/site", "./x", "C:work"]) {
      expect(isAbsoluteDirectory(cwd)).toBe(false);
    }
  });

  test("reads Windows from the user agent and anything else as POSIX", () => {
    expect(
      platformOfUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64)"),
    ).toBe("windows");
    expect(platformOfUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X)")).toBe(
      "posix",
    );
  });
});
