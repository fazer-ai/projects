import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// NOTE: deploy/projects.sh, the script the self-hosted pages run (fazer-ai/projects#1074). It runs
// here against a stand-in `docker` that answers from files and logs every call, a stand-in `curl`
// for the Free's raw download, and a real git repository with release tags, so each test reads what
// the script wrote and what it asked Docker to do. The real Docker path is the no-AI proof of the PR.
// NOTE: every test spawns git and bash a dozen times; on a loaded machine that passes 5 s.
setDefaultTimeout(60_000);

const SCRIPT = resolve(import.meta.dir, "../../deploy/projects.sh");
const DEPLOY = resolve(import.meta.dir, "../../deploy");
const FILES = [
  "compose.yaml",
  "compose.caddy.yaml",
  "Caddyfile",
  ".env.example",
];

const FAKE_DOCKER = `#!/usr/bin/env bash
F="$FAKE"
printf '%s\\n' "$*" >> "$F/calls"
case "$1" in
  info) exit 0 ;;
  image) grep -qx "$3" "$F/images" 2>/dev/null; exit $? ;;
  volume)
    case "$*" in
      *label=*) cat "$F/volumes-labeled" 2>/dev/null ;;
      *) cat "$F/volumes" 2>/dev/null ;;
    esac
    exit 0 ;;
  inspect)
    case "$3" in
      *RestartCount*)
        n=$(cat "$F/caddy-loops" 2>/dev/null || echo 0)
        test ! -e "$F/caddy-loops" || echo $((n + 1)) > "$F/caddy-loops"
        started=$(cat "$F/caddy-started" 2>/dev/null || echo 0)
        test ! -e "$F/caddy-started" || echo $((started + 1)) > "$F/caddy-started"
        status=$(cat "$F/caddy-status" 2>/dev/null || echo running)
        case "$3" in
          *StartedAt*) echo "$status $n $started" ;;
          *Status*) echo "$status $n" ;;
          *) echo "$n" ;;
        esac ;;
      *Health*) cat "$F/app-state" 2>/dev/null ||
        echo "$(sed -n 's/^PROJECTS_IMAGE=//p' .env):$(sed -n 's/^PROJECTS_VERSION=//p' .env) running healthy 0 0" ;;
      *Labels*) cat "$F/label" ;;
      *Mounts*) cat "$F/mount" ;;
      *Config.Image*) cat "$F/app-image" ;;
      *Config.Env*) cat "$F/app-env" 2>/dev/null ;;
    esac
    exit 0 ;;
  run) echo throwaway; exit 0 ;;
  ps)
    case "$*" in *publish=*) p=\${3#publish=}; cat "$F/publish-\${p%/tcp}" 2>/dev/null; exit 0 ;; esac
    test ! -e "$F/project-dirs" || exec cat "$F/project-dirs"; exit 0 ;;
  pull) grep -qx "$3" "$F/pull-fails" 2>/dev/null && exit 1; exit 0 ;;
  exec)
    case "$*" in *createdb*) ;; *) exit 0 ;; esac
    test -e "$F/hold" || exit 0
    exec bash "$F/hold" ;;
  rm) exit 0 ;;
  compose) shift ;;
  *) exit 0 ;;
esac
case "$*" in
  "version --short") echo 2.29.1 ;;
  "ls -a -q") cat "$F/projects" 2>/dev/null || true ;;
  *"config --quiet") test ! -e "$F/config-fails" ;;
  "config")
    if test -e "$F/config-fails"; then echo 'required variable DOMAIN is missing a value' >&2; exit 1; fi
    case "\${COMPOSE_FILE:-}" in
      *caddy*) printf 'services:\n  app:\n    image: x\n  caddy:\n    ports:\n      - mode: ingress\n%s        target: 80\n        published: "%s"\n        protocol: tcp\n      - target: 443\n        published: "443"\n      - target: 443\n        published: "443"\n        protocol: udp\n  postgres:\n    ports:\n      - target: 5432\n        published: "5432"\nnetworks: {}\n' "$(cat "$F/caddy-ip" 2>/dev/null)" "$(cat "$F/caddy-port" 2>/dev/null || echo 80)"; exit 0 ;;
    esac
    cat "$F/config-yaml" 2>/dev/null ||
      printf 'services:\n  app:\n    environment:\n      DATABASE_URL: postgres://projects:pw@postgres:5432/projects\n  postgres:\n    image: postgres\n' ;;
  *"config --images")
    printf 'images-for %s\n' "\${PROJECTS_VERSION:-.env}" >> "$F/calls"
    cat "$F/compose-images" 2>/dev/null || echo "img:tag" ;;
  "config --format json") cat "$F/config-json" 2>/dev/null || true ;;
  "ps -a -q postgres") printf 'ps-project %s\n' "\${COMPOSE_PROJECT_NAME:-unset}" >> "$F/calls"; echo pgid ;;
  "ps -a -q app") echo appid ;;
  "ps -a -q caddy") echo caddyid ;;
  "logs --tail"*) echo "caddy: bad Caddyfile, setup?token=tok-SECRET" ;;
  "ps -q app") cat "$F/running-app" 2>/dev/null || true ;;
  "exec -T app wget"*)
    if test -e "$F/health"; then grep . "$F/health"; exit $?; fi
    echo '{"status":"ok","db":{"ok":true}}' ;;
  "up "*) test ! -e "$F/up-fails" || exit 1
    if test -e "$F/hold-up"; then rm "$F/hold-up"; exec bash "$F/hold"; fi
    if test -e "$F/caddy-fails" && grep -q '^COMPOSE_FILE=.*caddy' .env; then exit 1; fi
    printf 'up-project %s\nup-pw %s\nup-db %s\nup-cf %s\nup-version %s\n' "\${COMPOSE_PROJECT_NAME:-unset}" "\${POSTGRES_PASSWORD:-unset}" "\${DATABASE_URL:-unset}" "\${COMPOSE_FILE:-unset}" "\${PROJECTS_VERSION:-.env}" >> "$F/calls" ;;
  "exec -T postgres pg_dump"*)
    echo DUMP
    if test -e "$F/hold-dump"; then exec bash "$F/hold"; fi ;;
  "logs app") echo "First-run setup required: https://projects.example.com/setup?token=tok-SECRET" ;;
esac
`;

// NOTE: the raw download of the Free: a file of deploy/ by its URL, failing for the one named in
// $FAKE/curl-fails, which is how a download cut halfway looks.
const FAKE_CURL = `#!/usr/bin/env bash
F="$FAKE"
out="" url=""
while test $# -gt 0; do
  case "$1" in -o) out=$2; shift 2 ;; -*) shift ;; *) url=$1; shift ;; esac
done
name=\${url##*/}
printf 'curl %s\\n' "$url" >> "$F/calls"
test -z "\${HTTPS_PROXY:-}" || printf 'curl-proxy %s %s\\n' "$HTTPS_PROXY" "\${REQUESTS_CA:-unset}" >> "$F/calls"
case "$url" in https://projects.example.com/*)
  if test -e "$F/answer"; then cat "$F/answer"; else printf '{"status":"ready"}\n200'; fi
  exit 0 ;;
esac
if test -e "$F/curl-fails" && test "$(cat "$F/curl-fails")" = "$name"; then exit 22; fi
if test -e "$F/curl-cut"; then head -c 99 "$F/raw/$name" > "$out"; exit 18; fi
cp "$F/raw/$name" "$out"
`;

// NOTE: the ports this machine really listens on never decide a test.
const FAKE_SS = `#!/usr/bin/env bash
list=listening
test "$1" != -lun || list=listening-udp
echo 'State  Recv-Q Send-Q Local Address:Port Peer Address:Port'
cat "$FAKE/$list" 2>/dev/null || true
`;

let root: string;
let fake: string;
let home: string;
let src: string;

// NOTE: CI has no git identity; these commits live only in the test's folder.
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "projects-sh test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "projects-sh test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function sh(cmd: string[], cwd: string) {
  const r = Bun.spawnSync(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: GIT_ENV,
  });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${r.stderr}`);
  return r.stdout.toString();
}

// NOTE: a source clone with deploy/ at two release tags. Its origin is a local bare repository named
// like the Pro's (`projects-pro.git`), and a second one like the Free's, so a fetch never leaves the
// machine and the edition is read from the name, as from the hub's clone URL.
function makeSource() {
  src = join(root, "src");
  mkdirSync(join(src, "deploy"), { recursive: true });
  for (const f of [...FILES, "projects.sh"])
    writeFileSync(join(src, "deploy", f), readFileSync(join(DEPLOY, f)));
  sh(["git", "init", "-q"], src);
  sh(["git", "add", "-A"], src);
  sh(["git", "commit", "-qm", "r1"], src);
  sh(["git", "tag", "v1.25.0"], src);
  writeFileSync(
    join(src, "deploy", "Caddyfile"),
    "{$DOMAIN} {\n\treverse_proxy app:3000\n}\n",
  );
  sh(["git", "commit", "-qam", "r2"], src);
  sh(["git", "tag", "v1.26.0"], src);
  for (const name of ["projects-pro.git", "projects.git"])
    sh(["git", "clone", "-q", "--bare", src, join(root, "remote", name)], root);
  sh(
    [
      "git",
      "remote",
      "add",
      "origin",
      join(root, "remote", "projects-pro.git"),
    ],
    src,
  );
}

const scriptEnv = () => ({
  PATH: `${join(root, "bin")}:${process.env.PATH}`,
  HOME: home,
  FAKE: fake,
  GIT_TERMINAL_PROMPT: "0",
  PROJECTS_RAW_URL: "https://raw.example.test/fazer-ai/projects",
});

function run(
  args: string[],
  opts: { script?: string; stdin?: string; env?: Record<string, string> } = {},
) {
  const r = Bun.spawnSync(
    ["bash", opts.script ?? join(src, "deploy", "projects.sh"), ...args],
    {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...scriptEnv(), ...opts.env },
    },
  );
  return {
    code: r.exitCode,
    out: r.stdout.toString(),
    err: r.stderr.toString(),
    calls: existsSync(join(fake, "calls"))
      ? readFileSync(join(fake, "calls"), "utf8").split("\n").filter(Boolean)
      : [],
  };
}

// NOTE: the command that is running when the terminal goes away: it says so, waits, and then fails
// with a code of its own and no message. It also ends when the test's folder is gone: a signal to the
// script alone leaves it running, and nothing would tell it to stop.
const HOLD = `touch "$FAKE/held"
while test -e "$FAKE" && test ! -e "$FAKE/go"; do sleep 0.05; done
echo held-ended >> "$FAKE/calls"
exit 7
`;

// NOTE: runs the script until the command that holds, takes its output away and then either lets that
// command fail or sends a signal: SIGHUP (a closed terminal) and SIGINT (Ctrl+C) reach every process in
// it, SIGTERM (a `kill`) reaches the script alone, whose command goes on.
type Cut = "closed output" | "SIGHUP" | "SIGINT" | "SIGTERM";
async function cutOff(args: string[], how: Cut, errors?: string) {
  writeFileSync(join(fake, "hold"), HOLD);
  const child = spawn("bash", [join(src, "deploy", "projects.sh"), ...args], {
    cwd: root,
    detached: true,
    stdio: ["ignore", "pipe", errors ? openSync(errors, "w") : "pipe"],
    env: {
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      HOME: home,
      FAKE: fake,
      TMPDIR: join(root, "tmp"),
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  const ended = new Promise<number | string | null>((done) =>
    child.on("exit", (code, signal) => done(signal ?? code)),
  );
  // NOTE: read, so the script never waits on a full pipe before it gets there.
  child.stdout?.resume();
  child.stderr?.resume();
  while (!existsSync(join(fake, "held")) && child.exitCode === null)
    await Bun.sleep(20);
  child.stdout?.destroy();
  child.stderr?.destroy();
  if (how === "SIGHUP" || how === "SIGINT")
    process.kill(-(child.pid as number), how);
  if (how === "SIGTERM") {
    process.kill(child.pid as number, how);
    // NOTE: time for a script that does not wait for its command to go on beside it.
    await Bun.sleep(500);
  }
  // NOTE: SIGINT too: bash ignores one that lands while the command it waits for ends well, so the loop
  // that holds goes on when its `sleep` finishes at that moment, and the test would never end.
  if (how !== "SIGHUP") writeFileSync(join(fake, "go"), "");
  return ended;
}

const REPO = resolve(import.meta.dir, "../..");

// NOTE: what the repository's .gitignore leaves out, asked of git itself, by path alone.
const gitIgnored = (rel: string) =>
  Bun.spawnSync(["git", "-C", REPO, "check-ignore", "-q", "--no-index", rel])
    .exitCode === 0;

// NOTE: .dockerignore read the way Docker reads it: the last pattern that matches the path or one of
// its parent folders wins, and a `!` pattern takes the path back in.
function dockerIgnored(rel: string) {
  const parts = rel.split("/");
  let ignored = false;
  for (const raw of readFileSync(join(REPO, ".dockerignore"), "utf8").split(
    "\n",
  )) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    const glob = new Bun.Glob(negated ? line.slice(1) : line);
    if (parts.some((_, i) => glob.match(parts.slice(0, i + 1).join("/"))))
      ignored = !negated;
  }
  return ignored;
}

const install = (dir = join(home, "projects"), extra: string[] = []) =>
  run([
    "install",
    "--version",
    "v1.25.0",
    "--domain",
    "projects.example.com",
    "--dir",
    dir,
    ...extra,
  ]);

const env = (dir: string) =>
  Object.fromEntries(
    readFileSync(join(dir, ".env"), "utf8")
      .split("\n")
      .map((l) => l.match(/^([A-Z0-9_]+)=(.*)$/))
      .filter((m): m is RegExpMatchArray => m !== null)
      .map((m) => [m[1], m[2]]),
  ) as Record<string, string>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "projects-sh-"));
  fake = join(root, "fake");
  home = join(root, "home");
  mkdirSync(fake);
  mkdirSync(home);
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "docker"), FAKE_DOCKER);
  writeFileSync(join(root, "bin", "curl"), FAKE_CURL);
  writeFileSync(join(root, "bin", "ss"), FAKE_SS);
  chmodSync(join(root, "bin", "ss"), 0o755);
  chmodSync(join(root, "bin", "docker"), 0o755);
  chmodSync(join(root, "bin", "curl"), 0o755);
  writeFileSync(join(fake, "images"), "img:tag\n");
  mkdirSync(join(root, "remote"));
  mkdirSync(join(root, "tmp"));
  makeSource();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("projects.sh install", () => {
  test("writes the release's files and a private .env with the Pro image, the tag, the domain and three new secrets", () => {
    const dir = join(home, "projects");
    const r = install();
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    for (const f of FILES)
      expect(readFileSync(join(dir, f), "utf8")).toBe(
        sh(["git", "show", `v1.25.0:deploy/${f}`], src),
      );
    expect(statSync(join(dir, ".env")).mode & 0o777).toBe(0o600);
    const e = env(dir);
    expect(e.PROJECTS_IMAGE).toBe("harbor.fazer.ai/projects-pro/projects");
    expect(e.PROJECTS_VERSION).toBe("v1.25.0");
    expect(e.DOMAIN).toBe("projects.example.com");
    expect(e.COMPOSE_PROJECT_NAME).toBe("projects");
    // NOTE: fazer-ai/projects#1027. A new installation has no bucket and starts.
    expect(e.ATTACHMENTS_ENABLED).toBe("false");
    const secrets = ["POSTGRES_PASSWORD", "JWT_SECRET", "ENCRYPTION_KEY"].map(
      (k) => e[k],
    );
    for (const s of secrets) expect(s).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(secrets).size).toBe(3);
    expect(e.COMPOSE_FILE).toBeUndefined();
    expect(r.calls).toContain("compose up -d --wait --remove-orphans");
    // NOTE: the /setup token is printed only to a terminal, never into a captured output.
    expect(r.out).not.toContain("tok-SECRET");
    expect(r.out).toContain("docker compose logs app | grep -o");
  });

  test("an exported COMPOSE_PROJECT_NAME or COMPOSE_FILE does not steer the install to another project", () => {
    const r = run(
      [
        "install",
        "--version",
        "v1.25.0",
        "--domain",
        "projects.example.com",
        "--dir",
        join(home, "projects"),
      ],
      { env: { COMPOSE_PROJECT_NAME: "other", COMPOSE_FILE: "x.yaml" } },
    );
    expect(r.code).toBe(0);
    expect(r.calls).toContain("up-project unset");
  });

  test("a secret exported in the shell does not replace the new .env's", () => {
    const r = install(join(home, "projects"), []);
    expect(r.code).toBe(0);
    const again = run(
      [
        "install",
        "--version",
        "v1.25.0",
        "--domain",
        "projects.example.com",
        "--dir",
        join(home, "other"),
      ],
      { env: { POSTGRES_PASSWORD: "from-the-shell" } },
    );
    expect(again.code).toBe(0);
    expect(again.calls).not.toContain("up-pw from-the-shell");
    expect(again.calls).toContain("up-pw unset");
  });

  test("a DATABASE_URL or COMPOSE_FILE exported in the shell does not reach a new installation whose .env sets none", () => {
    // NOTE: DATABASE_URL is commented out in the new .env; an inherited one would point the new app (and its migrations) at another database.
    const r = run(
      [
        "install",
        "--version",
        "v1.25.0",
        "--domain",
        "projects.example.com",
        "--dir",
        join(home, "projects"),
      ],
      {
        env: {
          DATABASE_URL: "postgres://u:p@other-host:5432/other",
          COMPOSE_FILE: "/srv/other/compose.yaml",
        },
      },
    );
    expect(r.code).toBe(0);
    expect(r.calls).toContain("up-db unset");
    expect(r.calls).toContain("up-cf unset");
  });

  test("the Free clone installs the Free image, and --caddy turns Caddy on in .env", () => {
    sh(
      [
        "git",
        "remote",
        "set-url",
        "origin",
        join(root, "remote", "projects.git"),
      ],
      src,
    );
    const dir = join(home, "projects");
    expect(install(dir, ["--caddy"]).code).toBe(0);
    expect(env(dir).PROJECTS_IMAGE).toBe("ghcr.io/fazer-ai/projects");
    expect(env(dir).COMPOSE_FILE).toBe("compose.yaml:compose.caddy.yaml");
  });

  test("refuses a folder that exists, a Compose project of that name and volumes left behind, touching nothing", () => {
    const dir = join(home, "projects");
    mkdirSync(dir);
    let r = install();
    expect(r.code).toBe(1);
    expect(r.err).toContain("already exists");
    expect(readdirSync(dir)).toEqual([]);
    rmSync(dir, { recursive: true });

    writeFileSync(join(fake, "projects"), "other\nprojects\n");
    r = install();
    expect(r.code).toBe(1);
    expect(r.err).toContain("Compose project named projects");
    expect(existsSync(dir)).toBe(false);

    writeFileSync(join(fake, "projects"), "projects-pro\n");
    writeFileSync(join(fake, "volumes-labeled"), "projects_postgres\n");
    r = install();
    expect(r.code).toBe(1);
    expect(r.err).toContain("volumes");
    expect(existsSync(dir)).toBe(false);
    expect(r.calls.some((c) => c.startsWith("compose up"))).toBe(false);
  });

  // NOTE: fazer-ai/projects#1697. The person runs the next docker compose in the same shell.
  for (const [how, extra] of [
    ["left to be started", ["--no-start"]],
    ["that does not start", []],
  ] as const)
    test(`an installation ${how} names what the shell exports over its .env, and nothing when there is nothing`, () => {
      writeFileSync(join(fake, "up-fails"), "");
      const args = (dir: string) =>
        "install --version v1.25.0 --domain projects.example.com --dir"
          .split(" ")
          .concat(dir, extra);
      const r = run(args(join(home, "one")), {
        env: {
          COMPOSE_PROJECT_NAME: "another-stack",
          DATABASE_URL: "postgres://u:pw@db.example.com/x",
          DOMAIN: "projects.example.com",
          UNRELATED: "1",
        },
      });
      const text = r.out + r.err;
      expect(text).toContain("unset COMPOSE_PROJECT_NAME DATABASE_URL");
      expect(text).not.toContain("another-stack");
      expect(text).not.toContain("db.example.com");
      expect(text).not.toMatch(/unset[^\n]*(DOMAIN|UNRELATED)/);
      const last = text.trimEnd().split("\n").at(-1);
      expect(last).toContain("docker compose up -d --wait");
      const plain = run(args(join(home, "two")));
      expect(plain.out + plain.err).not.toContain("unset");
    });

  test("a volume named after the project without Compose labels stops install, other projects' volumes do not", () => {
    // NOTE: `docker volume create projects_postgres` has no Compose labels; installing over it would start Postgres on its old data.
    writeFileSync(
      join(fake, "volumes"),
      "other_postgres\nprojects-pro_postgres\nprojectsx_storage\n",
    );
    let r = install();
    expect(r.code).toBe(0);
    rmSync(join(home, "projects"), { recursive: true });

    writeFileSync(join(fake, "volumes"), "other_postgres\nprojects_postgres\n");
    writeFileSync(join(fake, "calls"), "");
    r = install();
    expect(r.code).toBe(1);
    expect(r.err).toContain("projects_postgres");
    expect(existsSync(join(home, "projects"))).toBe(false);
    expect(r.calls.some((c) => c.startsWith("compose up"))).toBe(false);
  });

  test("a download cut halfway leaves no install folder and no temporary one", () => {
    // NOTE: piped from curl, the script has no clone: it downloads from the Free's raw files.
    const raw = join(fake, "raw");
    mkdirSync(raw);
    for (const f of FILES)
      writeFileSync(join(raw, f), readFileSync(join(DEPLOY, f)));
    writeFileSync(join(fake, "curl-fails"), "Caddyfile");
    const script = join(root, "piped.sh");
    writeFileSync(script, readFileSync(SCRIPT));
    const r = run(
      ["install", "--version", "v1.25.0", "--domain", "projects.example.com"],
      { script },
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain("deploy/Caddyfile");
    expect(r.calls).toContain(
      "curl https://raw.example.test/fazer-ai/projects/v1.25.0/deploy/compose.yaml",
    );
    expect(readdirSync(home)).toEqual([]);
  });

  test("a pull that fails leaves no install folder, names only the image it could not pull, and the same command then works", () => {
    const dir = join(home, "projects");
    const app = "harbor.fazer.ai/projects-pro/projects:v1.25.0";
    writeFileSync(join(fake, "compose-images"), `${app}\npostgres:18-alpine\n`);
    writeFileSync(join(fake, "images"), "postgres:18-alpine\n");
    writeFileSync(join(fake, "pull-fails"), `${app}\n`);
    let r = install();
    expect(r.code).toBe(1);
    expect(r.err).toContain(`could not pull ${app}: run the docker login`);
    expect(r.err).not.toContain("postgres");
    expect(r.calls).toContain(`pull -q ${app}`);
    expect(r.calls.some((c) => c.includes("pull -q postgres"))).toBe(false);
    expect(existsSync(dir)).toBe(false);
    expect(
      readdirSync(home).filter((f) => f.startsWith(".projects-install")),
    ).toEqual([]);
    rmSync(join(fake, "pull-fails"));
    r = install();
    expect(r.code).toBe(0);
    expect(existsSync(join(dir, ".env"))).toBe(true);
  });

  test("refuses a moving tag and a domain with a scheme before anything runs", () => {
    let r = run([
      "install",
      "--version",
      "latest",
      "--domain",
      "projects.example.com",
    ]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("release tag");
    r = run([
      "install",
      "--version",
      "v1.25.0",
      "--domain",
      "https://projects.example.com",
    ]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("no https://");
    expect(r.calls).toEqual([]);
  });

  test("a release whose own script differs runs that script, not the clone's", () => {
    // NOTE: the clone's working tree is newer than the tag here; the tag's copy prints a mark.
    const marked = readFileSync(SCRIPT, "utf8").replace(
      'main "$@"',
      'echo "pinned script of the tag"; main "$@"',
    );
    writeFileSync(join(src, "deploy", "projects.sh"), marked);
    sh(["git", "commit", "-qam", "r3"], src);
    sh(["git", "tag", "v1.27.0"], src);
    writeFileSync(join(src, "deploy", "projects.sh"), readFileSync(SCRIPT));
    const r = run([
      "install",
      "--version",
      "v1.27.0",
      "--domain",
      "projects.example.com",
      "--no-start",
    ]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("pinned script of the tag");
  });
});

// NOTE: fazer-ai/projects#1391. What the script made is removed before it says anything: with the
// terminal gone, the message cannot be written, and that must not leave the rest behind.
describe("projects.sh when the terminal goes away", () => {
  // NOTE: on a SIGHUP, bash may end by it, by the 129 of the command that died, or by a SIGPIPE of its
  // own "Hangup" line: which one is not the script's to choose.
  for (const [how, ends] of [
    ["closed output", [7]],
    ["SIGHUP", ["SIGHUP", "SIGPIPE", 129]],
  ] as const) {
    test(`install leaves no temporary folder with the new secrets (${how})`, async () => {
      // NOTE: the last chmod before the folder gets its name: the secrets are already in its .env.
      writeFileSync(
        join(root, "bin", "chmod"),
        `#!/usr/bin/env bash
test "$1" = 755 || exec /bin/chmod "$@"
cp "$2/.env" "$FAKE/env-at-the-cut"
exec bash "$FAKE/hold"
`,
      );
      chmodSync(join(root, "bin", "chmod"), 0o755);
      const ended = await cutOff(
        [
          "install",
          "--version",
          "v1.25.0",
          "--domain",
          "projects.example.com",
          "--dir",
          join(home, "projects"),
        ],
        how,
      );
      expect(readFileSync(join(fake, "env-at-the-cut"), "utf8")).toMatch(
        /^JWT_SECRET=[0-9a-f]{64}$/m,
      );
      expect(readdirSync(home)).toEqual([]);
      expect(ends).toContain(ended as never);
    });

    test(`check-backup leaves no throwaway database (${how})`, async () => {
      const dump = join(root, "x.dump");
      writeFileSync(dump, "DUMP");
      const ended = await cutOff(["check-backup", dump], how);
      const calls = readFileSync(join(fake, "calls"), "utf8").split("\n");
      expect(calls).toContain("rm -fv throwaway");
      expect(ends).toContain(ended as never);
    });
  }
});

// NOTE: fazer-ai/projects#1399. The copy of .env holds every secret, and the dump a part of the database.
describe("projects.sh cut short removes the temporary file it was writing", () => {
  const dir = () => join(home, "projects");
  // NOTE: everything under the folder, with what each file holds, so a file left behind has a name and
  // one changed on the way shows.
  const tree = (folder: string) =>
    (readdirSync(folder, { recursive: true }) as string[])
      .filter((f) => statSync(join(folder, f)).isFile())
      .sort()
      .map((f) => `${f}: ${readFileSync(join(folder, f), "utf8")}`);

  // NOTE: the chmod of the copy, already written: the last command before it takes the .env's place.
  const holdEnvCopy = () => {
    writeFileSync(
      join(root, "bin", "chmod"),
      `#!/usr/bin/env bash
case "$2" in .env.*) ;; *) exec /bin/chmod "$@" ;; esac
cp "$2" "$FAKE/copy-at-the-cut"
exec bash "$FAKE/hold"
`,
    );
    chmodSync(join(root, "bin", "chmod"), 0o755);
  };

  test("the copy of .env, when it is not the first temporary file of the run", async () => {
    expect(install().code).toBe(0);
    holdEnvCopy();
    const backups = join(home, "backups");
    await cutOff(
      [
        "update",
        "--version",
        "v1.26.0",
        "--dir",
        dir(),
        "--backup-dir",
        backups,
      ],
      "SIGHUP",
    );
    expect(existsSync(join(fake, "copy-at-the-cut"))).toBe(true);
    // NOTE: the backup, finished before the cut, stays.
    expect(readdirSync(backups)).toHaveLength(1);
    expect(
      readdirSync(dir())
        .filter((f) => f.startsWith(".env"))
        .sort(),
    ).toEqual([".env", ".env.example"]);
  });

  for (const how of ["closed output", "SIGHUP", "SIGINT", "SIGTERM"] as const) {
    test(`the copy of .env (${how})`, async () => {
      expect(install().code).toBe(0);
      holdEnvCopy();
      const before = tree(dir());
      const ended = await cutOff(["https", "--dir", dir()], how);
      expect(readFileSync(join(fake, "copy-at-the-cut"), "utf8")).toMatch(
        /^JWT_SECRET=[0-9a-f]{64}$/m,
      );
      expect(tree(dir())).toEqual(before);
      expect(ended).not.toBe(0);
    });

    test(`the database dump (${how})`, async () => {
      expect(install().code).toBe(0);
      const backups = join(home, "backups");
      writeFileSync(join(fake, "hold-dump"), "");
      const ended = await cutOff(
        ["backup", "--dir", dir(), "--backup-dir", backups],
        how,
      );
      expect(readFileSync(join(fake, "calls"), "utf8")).toContain("pg_dump");
      expect(readdirSync(backups)).toEqual([]);
      expect(ended).not.toBe(0);
    });

    test(`the release's own copy of the script (${how})`, async () => {
      writeFileSync(
        join(src, "deploy", "projects.sh"),
        readFileSync(SCRIPT, "utf8").replace(
          'main "$@"',
          'ls "$TMPDIR" > "$FAKE/tmp-at-the-cut"; bash "$FAKE/hold"; main "$@"',
        ),
      );
      sh(["git", "commit", "-qam", "r3"], src);
      sh(["git", "tag", "v1.27.0"], src);
      writeFileSync(join(src, "deploy", "projects.sh"), readFileSync(SCRIPT));
      const ended = await cutOff(
        [
          "install",
          "--version",
          "v1.27.0",
          "--domain",
          "projects.example.com",
          "--no-start",
        ],
        how,
      );
      expect(readFileSync(join(fake, "tmp-at-the-cut"), "utf8")).toMatch(
        /^projects-sh\.\w{6}$/m,
      );
      expect(readdirSync(join(root, "tmp"))).toEqual([]);
      expect(ended).not.toBe(0);
    });
  }

  test("a backup and an update that end well keep what they made and nothing else", () => {
    expect(install().code).toBe(0);
    const backups = join(home, "backups");
    const r = run([
      "update",
      "--version",
      "v1.26.0",
      "--dir",
      dir(),
      "--backup-dir",
      backups,
    ]);
    expect(r.code).toBe(0);
    expect(readdirSync(backups)).toEqual([
      expect.stringMatching(/^projects-[\d-]+-\w{6}\.dump$/),
    ]);
    expect(readdirSync(dir()).sort()).toEqual([
      ".env",
      ".env.example",
      "Caddyfile",
      "Caddyfile.v1.26.0",
      "compose.caddy.yaml",
      "compose.yaml",
    ]);
  });
});

// NOTE: puts a command of its own ahead of the machine's.
function stand(name: string, body: string) {
  writeFileSync(join(root, "bin", name), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(join(root, "bin", name), 0o755);
}

const hidden = (dir: string) =>
  readdirSync(dir).filter((f) => f.startsWith(".") && !f.startsWith(".env.ex"));

// NOTE: fazer-ai/projects#1079. A command that is refused or fails halfway leaves things as they were.
describe("projects.sh https, when it cannot turn Caddy on", () => {
  const dir = () => join(home, "projects");
  const https = () => run(["https", "--dir", dir()]);
  const ups = (calls: string[]) =>
    calls.filter((c) => c.startsWith("compose up")).length;
  let before: string;

  beforeEach(() => {
    expect(install().code).toBe(0);
    before = readFileSync(join(dir(), ".env"), "utf8");
    stand(
      "sleep",
      `case "$1" in 3|5) ;; *) exec ${Bun.which("sleep")} "$@" ;; esac`,
    );
    writeFileSync(join(fake, "calls"), "");
  });

  test.each([
    ["80", "0.0.0.0:80"],
    ["443", "[::]:443"],
    ["80", "127.0.0.1:80"],
  ])("a port %s in use stops it before any change", (port, address) => {
    writeFileSync(
      join(fake, "listening"),
      `LISTEN 0 511 ${address} 0.0.0.0:*\n`,
    );
    const r = https();
    expect(r.code).toBe(1);
    expect(r.err).toContain(`port ${port} (tcp) is in use by another program`);
    expect(readFileSync(join(dir(), ".env"), "utf8")).toBe(before);
    expect(ups(r.calls)).toBe(0);
  });

  test("a port that only looks like 80, or that another service publishes, does not stop it", () => {
    writeFileSync(
      join(fake, "listening"),
      "LISTEN 0 511 0.0.0.0:8080 0.0.0.0:80\nLISTEN 0 511 0.0.0.0:800 0.0.0.0:*\nLISTEN 0 511 127.0.0.1:5432 0.0.0.0:*\n",
    );
    expect(https().code).toBe(0);
  });

  test("the port an override gives Caddy is the one checked", () => {
    writeFileSync(join(fake, "caddy-port"), "8081");
    writeFileSync(
      join(fake, "listening"),
      "LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\n",
    );
    expect(https().code).toBe(0);
  });

  test("UDP 443 in use stops it too, and TCP or UDP on their own port do not mix", () => {
    const udp = join(fake, "listening-udp");
    writeFileSync(udp, "UNCONN 0 0 *:80 *:*\n");
    expect(https().code).toBe(0);
    writeFileSync(join(dir(), ".env"), before);
    writeFileSync(udp, "UNCONN 0 0 *:443 *:*\n");
    const r = https();
    expect(r.err).toContain("port 443 (udp) is in use by another program");
    expect(readFileSync(join(dir(), ".env"), "utf8")).toBe(before);
  });

  test.each([
    ["another address", "203.0.113.6:80", 0],
    ["the same address", "203.0.113.5:80", 1],
    ["the same address on an interface", "203.0.113.5%eth0:80", 1],
    ["every address", "*:80", 1],
    ["every IPv6 address", "[::]:80", 1],
  ])(
    "Caddy bound to one address, and port 80 in use at %s",
    (_name, address, code) => {
      writeFileSync(join(fake, "caddy-ip"), "        host_ip: 203.0.113.5\n");
      writeFileSync(
        join(fake, "listening"),
        `LISTEN 0 511 ${address} 0.0.0.0:*\n`,
      );
      expect(https().code).toBe(code);
    },
  );

  test("a port held by a container of this folder does not stop it, one of another folder does", () => {
    writeFileSync(
      join(fake, "listening"),
      "LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\n",
    );
    writeFileSync(join(fake, "publish-80"), "/srv/other\n");
    expect(https().code).toBe(1);
    writeFileSync(join(fake, "publish-80"), `${dir()}\n`);
    expect(https().code).toBe(0);
  });

  test("Caddy that does not start puts .env and the services of before back", () => {
    writeFileSync(join(fake, "caddy-fails"), "");
    const r = https();
    expect(r.code).toBe(1);
    expect(r.err).toContain(
      ".env is back as it was and the services of before are running",
    );
    expect(readFileSync(join(dir(), ".env"), "utf8")).toBe(before);
    expect(statSync(join(dir(), ".env")).mode & 0o777).toBe(0o600);
    expect(ups(r.calls)).toBe(2);
    expect(hidden(dir())).toEqual([".env"]);
    const log = join(dir(), "caddy-failed.log");
    expect(r.err).toContain(log);
    expect(r.err).toContain("run `projects.sh https` again");
    expect(r.err).not.toContain("finish with");
    expect(r.out + r.err).not.toContain("bad Caddyfile");
    expect(readFileSync(log, "utf8")).toBe(
      "caddy: bad Caddyfile, setup?token=REDACTED\n",
    );
    expect(statSync(log).mode & 0o777).toBe(0o600);
    expect(gitIgnored("deploy/caddy-failed.log")).toBe(true);
    expect(dockerIgnored("deploy/caddy-failed.log")).toBe(true);
  });

  test.each([
    ["restarts in a loop", "caddy-loops", "1"],
    ["is not running", "caddy-status", "restarting"],
    ["runs for an instant between two restarts", "caddy-started", "1"],
  ])(
    "Caddy that %s after the start counts as not started",
    (_name, file, value) => {
      writeFileSync(join(fake, file), value);
      const r = https();
      expect(r.code).toBe(1);
      expect(r.err).toContain("Caddy did not start");
      expect(readFileSync(join(dir(), ".env"), "utf8")).toBe(before);
      expect(ups(r.calls)).toBe(2);
    },
  );

  test("a Caddy image that cannot be pulled changes nothing", () => {
    writeFileSync(join(fake, "compose-images"), "caddy:x\n");
    writeFileSync(join(fake, "pull-fails"), "caddy:x\n");
    const r = https();
    expect(r.code).toBe(1);
    expect(r.err).toContain("could not pull caddy:x");
    expect(r.err).toContain("Caddy was not turned on. Nothing was changed.");
    expect(r.out).not.toContain("COMPOSE_FILE=");
    expect(ups(r.calls)).toBe(0);
    expect(readFileSync(join(dir(), ".env"), "utf8")).toBe(before);
  });

  for (const how of ["SIGHUP", "SIGINT", "SIGTERM"] as const)
    test(`cut before Caddy is on, it puts .env back (${how})`, async () => {
      writeFileSync(join(fake, "hold-up"), "");
      expect(await cutOff(["https", "--dir", dir()], how)).not.toBe(0);
      expect(readFileSync(join(dir(), ".env"), "utf8")).toBe(before);
      expect(hidden(dir())).toEqual([".env"]);
      // NOTE: the services of before come back after the command that was running ended.
      const calls = readFileSync(join(fake, "calls"), "utf8").split("\n");
      expect(ups(calls)).toBe(2);
      if (how === "SIGTERM")
        expect(calls.indexOf("held-ended")).toBeLessThan(
          calls.findLastIndex((c) => c.startsWith("compose up")),
        );
    });

  test("stopped with Ctrl+C while the services start, it does not say it was before the first step", async () => {
    const errors = join(root, "errors");
    writeFileSync(join(fake, "hold-up"), "");
    const args = ["https", "--dir", dir()];
    expect(await cutOff(args, "SIGINT", errors)).not.toBe(0);
    const said = readFileSync(errors, "utf8");
    expect(said).toContain("the services of before are running");
    // NOTE: bash 5 may leave out the line that says where it stopped, and then there is nothing to name.
    expect(said).not.toContain("before the first step");
    if (said.includes("error: stopped at"))
      expect(said).toContain('stopped at "starting"');
  });

  test("when the services of before do not start either, it does not say they run", () => {
    writeFileSync(join(fake, "up-fails"), "");
    const r = https();
    expect(r.code).toBe(1);
    expect(r.err).toContain("the services of before did not start either");
    expect(r.err).not.toContain("are running");
    expect(readFileSync(join(dir(), ".env"), "utf8")).toBe(before);
  });

  test("a start that fails with Caddy already on turns nothing off", () => {
    expect(https().code).toBe(0);
    const on = readFileSync(join(dir(), ".env"), "utf8");
    writeFileSync(join(fake, "calls"), "");
    writeFileSync(join(fake, "caddy-fails"), "");
    const r = https();
    expect(r.code).toBe(1);
    expect(readFileSync(join(dir(), ".env"), "utf8")).toBe(on);
    expect(ups(r.calls)).toBe(1);
    expect(hidden(dir())).toEqual([".env"]);
  });

  test("a server without curl is told so before any change", () => {
    rmSync(join(root, "bin", "curl"));
    // NOTE: only the commands the script uses, so the machine's own curl is out of reach.
    const used =
      "bash env awk sed grep tr cut sort cat mktemp chmod mv cp rm git dirname basename printenv";
    for (const name of used.split(" "))
      symlinkSync(Bun.which(name) as string, join(root, "bin", name));
    const r = run(["https", "--dir", dir()], {
      env: { PATH: join(root, "bin") },
    });
    expect(r.err).toContain("curl is not installed on this server");
    expect(r.code).toBe(1);
    expect(readFileSync(join(dir(), ".env"), "utf8")).toBe(before);
    expect(ups(r.calls)).toBe(0);
  });

  test.each([
    ["a redirect", '{"status":"ready"}\n301'],
    ["another server's page", "<html>welcome</html>\n200"],
    ["the app not ready", '{"status":"starting"}\n200'],
  ])("%s at the domain is not the app's answer", (_name, answer) => {
    writeFileSync(join(fake, "answer"), answer);
    const r = https();
    expect(r.code).toBe(1);
    expect(r.err).toContain("does not answer as this app");
    expect(r.out).not.toContain("example.com answers");
  });
});

describe("projects.sh install and update, refused or failing halfway", () => {
  const dir = () => join(home, "projects");

  test.each([
    ["fails", "exit 1"],
    ["prints nothing", "exit 0"],
  ])(
    "an openssl that %s leaves no installation, and the same command then works",
    (_name, body) => {
      stand("openssl", body);
      const r = install(dir(), ["--no-start"]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("openssl could not generate POSTGRES_PASSWORD");
      expect(readdirSync(home)).toEqual([]);
      rmSync(join(root, "bin", "openssl"));
      expect(install(dir(), ["--no-start"]).code).toBe(0);
    },
  );

  test("a tag of another release is refused by install and update before anything", () => {
    for (const tag of ["v1.24.0-mine.1", "v1.25.01", "v1.25.0.1", "v1.2.0-x"]) {
      const r = install(dir(), ["--tag", tag]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("the image tag");
      expect(existsSync(dir())).toBe(false);
    }
    expect(install(dir(), ["--tag", "v1.25.0-mine.1"]).code).toBe(0);
    writeFileSync(join(fake, "calls"), "");
    const r = run(
      ["update", "--version", "v1.26.0", "--dir", dir()].concat(
        "--tag",
        "v1.25.0-mine.2",
      ),
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain("is not of v1.26.0");
    expect(r.calls.filter((c) => /pg_dump|^pull|compose up/.test(c))).toEqual(
      [],
    );
    expect(env(dir()).PROJECTS_VERSION).toBe("v1.25.0-mine.1");
  });

  test("a file missing from the tag and one that could not be read are told apart", () => {
    const git = Bun.which("git");
    stand(
      "git",
      `case "$*" in *"show v1.25.0:deploy/Caddyfile") printf half; exit 128 ;; esac\nexec ${git} "$@"`,
    );
    const cut = install();
    expect(cut.code).toBe(1);
    expect(cut.err).toContain("could not read deploy/Caddyfile of v1.25.0");
    expect(cut.err).not.toContain("is not in");
    expect(readdirSync(home)).toEqual([]);
    stand(
      "git",
      `case "$*" in *ls-tree*Caddyfile) exit 128 ;; esac\nexec ${git} "$@"`,
    );
    expect(install().err).toContain("could not read v1.25.0");
    rmSync(join(root, "bin", "git"));
    sh(["git", "rm", "-q", "deploy/Caddyfile"], src);
    sh(["git", "commit", "-qm", "r3"], src);
    sh(["git", "tag", "v1.27.0"], src);
    const missing = run(
      ["install", "--version", "v1.27.0", "--dir", dir()].concat(
        "--domain",
        "projects.example.com",
      ),
    );
    expect(missing.err).toContain("deploy/Caddyfile is not in v1.27.0");
  });

  test("an update that is refused or fails keeps no copy of the release, and keeps the file to compare", () => {
    expect(install().code).toBe(0);
    const compose = join(dir(), "compose.yaml");
    const own = readFileSync(compose, "utf8");
    const update = () =>
      run(["update", "--version", "v1.26.0", "--dir", dir(), "--no-backup"]);
    writeFileSync(compose, `${own}# mine\n`);
    expect(update().code).toBe(1);
    expect(hidden(dir())).toEqual([".env"]);
    expect(existsSync(`${compose}.v1.25.0`)).toBe(true);
    writeFileSync(compose, own);
    writeFileSync(join(fake, "up-fails"), "");
    expect(update().code).toBe(1);
    expect(hidden(dir())).toEqual([".env"]);
  });

  test("a backup folder that exists keeps its permissions, a new one is private, and so is the dump", () => {
    expect(install().code).toBe(0);
    const shared = join(root, "shared");
    mkdirSync(shared);
    chmodSync(shared, 0o755);
    const fresh = join(root, "fresh");
    const mode = (path: string) => statSync(path).mode & 0o777;
    for (const [folder, want] of [
      [shared, 0o755],
      [fresh, 0o700],
    ] as const) {
      expect(run(["backup", "--dir", dir(), "--backup-dir", folder]).code).toBe(
        0,
      );
      expect(mode(folder)).toBe(want);
      const [dump] = readdirSync(folder);
      expect(mode(join(folder, dump as string))).toBe(0o600);
    }
  });
});

describe("projects.sh https", () => {
  test("keeps a compose.override.yaml in COMPOSE_FILE, after the Caddy file", () => {
    const dir = join(home, "projects");
    expect(install().code).toBe(0);
    writeFileSync(join(dir, "compose.override.yaml"), "services: {}\n");
    writeFileSync(join(fake, "calls"), "");
    const r = run(["https", "--dir", dir]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.calls.filter((c) => c.startsWith("compose up"))).toHaveLength(1);
    expect(r.out).toContain(
      "COMPOSE_FILE=compose.yaml:compose.caddy.yaml:compose.override.yaml",
    );
    expect(env(dir).COMPOSE_FILE).toBe(
      "compose.yaml:compose.caddy.yaml:compose.override.yaml",
    );
    expect(
      readFileSync(join(dir, ".env"), "utf8").match(/^COMPOSE_FILE=/gm)?.length,
    ).toBe(1);
  });
});

test("https keeps a compose.override.yml, the other spelling Compose reads", () => {
  const dir = join(home, "projects");
  expect(install().code).toBe(0);
  writeFileSync(join(dir, "compose.override.yml"), "services: {}\n");
  run(["https", "--dir", dir]);
  expect(env(dir).COMPOSE_FILE).toBe(
    "compose.yaml:compose.caddy.yaml:compose.override.yml",
  );
});

describe("projects.sh update", () => {
  const dir = () => join(home, "projects");
  const update = (extra: string[] = []) =>
    run(["update", "--version", "v1.26.0", "--dir", dir(), ...extra]);

  beforeEach(() => {
    expect(install().code).toBe(0);
    writeFileSync(join(fake, "calls"), "");
  });

  test("refuses a compose.yaml edited by hand, changing nothing", () => {
    writeFileSync(
      join(dir(), "compose.yaml"),
      `${readFileSync(join(dir(), "compose.yaml"), "utf8")}# mine\n`,
    );
    const r = update();
    expect(r.code).toBe(1);
    expect(r.err).toContain("compose.yaml was edited");
    expect(env(dir()).PROJECTS_VERSION).toBe("v1.25.0");
    expect(r.calls.some((c) => c.startsWith("compose up"))).toBe(false);
  });

  test("an edited compose.yaml is not printed, not even a secret in a block, and the file of the version in use is saved beside it", () => {
    writeFileSync(
      join(dir(), "compose.yaml"),
      `${readFileSync(join(dir(), "compose.yaml"), "utf8")}# JWT_SECRET: abc123secret\n# SMTP_PASSWORD: |-\n#   blockpassw0rd\n`,
    );
    const r = update();
    expect(r.code).toBe(1);
    expect(r.out + r.err).not.toContain("abc123secret");
    expect(r.out + r.err).not.toContain("blockpassw0rd");
    expect(r.err).toContain("compose.yaml.v1.25.0");
    expect(existsSync(join(dir(), "compose.yaml.v1.25.0"))).toBe(true);
    expect(r.calls.some((c) => c.startsWith("compose up"))).toBe(false);
  });

  test("a Caddyfile of its own stays, unprinted, with the release's saved beside it", () => {
    writeFileSync(
      join(dir(), "Caddyfile"),
      "x {\n  basicauth { me s3cr3thash }\n}\n",
    );
    const r = update(["--no-backup"]);
    expect(r.code).toBe(0);
    expect(r.out + r.err).not.toContain("s3cr3thash");
    expect(readFileSync(join(dir(), "Caddyfile"), "utf8")).toContain(
      "s3cr3thash",
    );
    expect(existsSync(join(dir(), "Caddyfile.v1.26.0"))).toBe(true);
  });

  test("a version exported in the shell stops the update before anything", () => {
    const r = run(
      ["update", "--version", "v1.26.0", "--dir", dir(), "--no-backup"],
      { env: { PROJECTS_VERSION: "v1.25.0-old" } },
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain("PROJECTS_VERSION is exported in this shell");
    expect(r.err).not.toContain("v1.25.0-old");
    expect(r.calls.some((c) => c.startsWith("compose up"))).toBe(false);
  });

  // NOTE: fazer-ai/projects#1697. In docker compose an exported variable wins over .env: equal to it when the
  // update starts, it is the old value once .env has the new one.
  test("a version exported at the one in use does not hold the update back, and is named without its value", () => {
    const exported = { env: { PROJECTS_VERSION: "v1.25.0" } };
    const args = ["update", "--version", "v1.26.0", "--dir", dir()];
    const r = run([...args, "--no-backup"], exported);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.calls).toContain("up-version .env");
    expect(r.calls).not.toContain("up-version v1.25.0");
    expect(r.out).toContain("unset PROJECTS_VERSION\n");
    expect(r.out.trimEnd().split("\n").at(-1)).toBe(
      "updated from v1.25.0 to v1.26.0",
    );
  });

  test("a proxy exported as in .env still reaches the downloads of the script", () => {
    const file = join(dir(), ".env");
    writeFileSync(
      file,
      `${readFileSync(file, "utf8")}HTTPS_PROXY=http://proxy.example.com:3128\nREQUESTS_CA=/ca.pem\n`,
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a Compose interpolation, not a template
    const override = "x-p: ${HTTPS_PROXY}\n";
    writeFileSync(join(dir(), "compose.override.yaml"), override);
    const r = run(["https", "--dir", dir()], {
      env: {
        HTTPS_PROXY: "http://proxy.example.com:3128",
        REQUESTS_CA: "/ca.pem",
      },
    });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.calls).toContain(
      "curl-proxy http://proxy.example.com:3128 /ca.pem",
    );
  });

  test("a start that fails after the update says to unset what the shell still exports", () => {
    writeFileSync(join(fake, "up-fails"), "");
    const r = run(
      ["update", "--version", "v1.26.0", "--dir", dir(), "--no-backup"],
      { env: { PROJECTS_VERSION: "v1.25.0" } },
    );
    expect(r.code).toBe(1);
    const [cause] = r.err.split("To go back to");
    expect(cause).toContain("run `unset PROJECTS_VERSION`");
    expect(cause).not.toContain("v1.25.0");
  });

  test("an exported DOMAIN equal to .env's is accepted, and another one is refused", () => {
    const args = ["update", "--version", "v1.26.0", "--dir", dir()];
    const other = run([...args, "--no-backup"], {
      env: { DOMAIN: "other.example.com" },
    });
    expect(other.code).toBe(1);
    expect(other.err).toContain("DOMAIN is exported in this shell");
    const same = run([...args, "--no-backup"], {
      env: { DOMAIN: "projects.example.com" },
    });
    expect(same.err).toBe("");
    expect(same.code).toBe(0);
    expect(same.out).not.toContain("unset");
  });

  test("https with COMPOSE_FILE exported at the one of .env starts with the new one", () => {
    const file = join(dir(), ".env");
    writeFileSync(
      file,
      `${readFileSync(file, "utf8")}COMPOSE_FILE=compose.yaml\n`,
    );
    const r = run(["https", "--dir", dir()], {
      env: { COMPOSE_FILE: "compose.yaml" },
    });
    expect(r.code).toBe(0);
    expect(env(dir()).COMPOSE_FILE).toBe("compose.yaml:compose.caddy.yaml");
    expect(r.calls).toContain("up-cf unset");
    expect(r.out).toContain("unset COMPOSE_FILE\n");
  });

  test("a project name that only the shell sets is asked for in .env, and then the update runs", () => {
    const file = join(dir(), ".env");
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(/^COMPOSE_PROJECT_NAME=.*\n/m, ""),
    );
    writeFileSync(join(fake, "project-dirs"), `${dir()}\n`);
    const before = readFileSync(file, "utf8");
    for (const args of [
      ["update", "--version", "v1.26.0", "--no-backup"],
      ["https"],
    ]) {
      const r = run([...args, "--dir", dir()], {
        env: { COMPOSE_PROJECT_NAME: "team" },
      });
      expect(r.code).toBe(1);
      expect(r.err).toContain(
        `Write COMPOSE_PROJECT_NAME=team in ${dir()}/.env`,
      );
      expect(r.err).not.toContain("unset");
      expect(readFileSync(file, "utf8")).toBe(before);
    }
    writeFileSync(file, `${before}COMPOSE_PROJECT_NAME=team\n`);
    const r = run(
      ["update", "--version", "v1.26.0", "--no-backup", "--dir", dir()],
      { env: { COMPOSE_PROJECT_NAME: "team" } },
    );
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("unset");
  });

  test("the database image is pulled again on an update, and a pull that fails keeps the one here", () => {
    const fixed =
      "img:tag\npostgres\npostgres:latest\npostgres:alpine\npostgres:18.1-alpine\ncaddy:2.11.9-alpine\n";
    writeFileSync(join(fake, "images"), `${fixed}postgres:18-alpine\n`);
    writeFileSync(join(fake, "compose-images"), `${fixed}postgres:18-alpine\n`);
    writeFileSync(join(fake, "pull-fails"), "postgres:18-alpine\n");
    const r = update(["--no-backup"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.calls.filter((c) => c.startsWith("pull"))).toEqual([
      "pull -q postgres:18-alpine",
    ]);
    expect(r.out).toContain(
      "could not pull postgres:18-alpine: going on with the one already on this server",
    );
  });

  test("the preflight reads a compose.override.yml too", () => {
    writeFileSync(join(dir(), "compose.override.yml"), "services: {}\n");
    const r = update(["--no-backup"]);
    expect(r.code).toBe(0);
    const pre = r.calls.find(
      (c) =>
        c.includes(".release-v1.26.0/compose.yaml") &&
        c.endsWith("config --quiet"),
    );
    expect(pre).toContain("-f compose.override.yml");
  });

  test("backup takes a DATABASE_URL with no port as this folder's postgres", () => {
    writeFileSync(
      join(fake, "config-yaml"),
      "services:\n  app:\n    environment:\n      DATABASE_URL: postgres://projects_app:pw@postgres/projects\n",
    );
    const r = run([
      "backup",
      "--dir",
      dir(),
      "--backup-dir",
      join(root, "backups"),
    ]);
    expect(r.code).toBe(0);
    expect(r.calls.some((c) => c.includes("pg_dump"))).toBe(true);
  });

  test("an exported project name is taken on a folder whose .env names none only when its containers are from that folder", () => {
    const legacy = join(home, "legacy");
    mkdirSync(legacy);
    writeFileSync(join(legacy, "compose.yaml"), "services: {}\n");
    writeFileSync(join(legacy, ".env"), "POSTGRES_PASSWORD=x\n");
    writeFileSync(join(fake, "project-dirs"), "/srv/elsewhere\n");
    const other = run(
      ["backup", "--dir", legacy, "--backup-dir", join(root, "backups")],
      { env: { COMPOSE_PROJECT_NAME: "team" } },
    );
    expect(other.code).toBe(1);
    expect(other.err).toContain("not the Compose project of");
    expect(other.calls.some((c) => c.includes("pg_dump"))).toBe(false);
    writeFileSync(join(fake, "project-dirs"), `${legacy}\n`);
    const same = run(
      ["backup", "--dir", legacy, "--backup-dir", join(root, "backups")],
      { env: { COMPOSE_PROJECT_NAME: "team" } },
    );
    expect(same.code).toBe(0);
  });

  test("check-backup counts people, not their agents", () => {
    const dump = join(root, "projects.dump");
    writeFileSync(dump, "DUMP\n");
    const r = run(["check-backup", dump]);
    expect(r.code).toBe(0);
    expect(
      r.calls.some((c) => c.includes("FROM users WHERE kind = $$HUMAN$$")),
    ).toBe(true);
  });

  test("an exported COMPOSE_FILE on a folder whose .env names none stops backup before anything", () => {
    const legacy = join(home, "legacy");
    mkdirSync(legacy);
    writeFileSync(join(legacy, "compose.yaml"), "services: {}\n");
    writeFileSync(join(legacy, ".env"), "POSTGRES_PASSWORD=x\n");
    const exported = { COMPOSE_FILE: "/srv/other/compose.yaml" };
    const backup = run(
      ["backup", "--dir", legacy, "--backup-dir", join(root, "backups")],
      { env: exported },
    );
    expect(backup.code).toBe(1);
    expect(backup.err).toContain("COMPOSE_FILE is exported in this shell");
    expect(backup.calls.some((c) => c.includes("pg_dump"))).toBe(false);
  });

  test("an exported variable the Compose file reads and .env leaves unset stops backup before anything", () => {
    const legacy = join(home, "legacy");
    mkdirSync(legacy);
    writeFileSync(
      join(legacy, "compose.yaml"),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a Compose interpolation, not a template
      "services:\n  app:\n    environment:\n      DATABASE_URL: ${DATABASE_URL:-postgres://projects:x@postgres:5432/projects}\n",
    );
    writeFileSync(
      join(legacy, ".env"),
      "POSTGRES_PASSWORD=x\n# DATABASE_URL=\n",
    );
    const r = run(
      ["backup", "--dir", legacy, "--backup-dir", join(root, "backups")],
      { env: { DATABASE_URL: "postgres://u:p@other-host:5432/other" } },
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain("DATABASE_URL is exported in this shell");
    expect(r.err).not.toContain("other-host");
    expect(r.calls.some((c) => c.includes("pg_dump"))).toBe(false);
  });

  test("refuses a compose.override.yaml that COMPOSE_FILE leaves out", () => {
    writeFileSync(join(dir(), "compose.override.yaml"), "services: {}\n");
    writeFileSync(
      join(dir(), ".env"),
      `${readFileSync(join(dir(), ".env"), "utf8")}COMPOSE_FILE=compose.yaml:compose.caddy.yaml\n`,
    );
    const r = update();
    expect(r.code).toBe(1);
    expect(r.err).toContain("COMPOSE_FILE");
    expect(env(dir()).PROJECTS_VERSION).toBe("v1.25.0");
  });

  test("pulls the new release's images before the backup, and a failed pull changes nothing", () => {
    const app = "harbor.fazer.ai/projects-pro/projects:v1.26.0";
    writeFileSync(join(fake, "compose-images"), `${app}\n`);
    writeFileSync(join(fake, "pull-fails"), `${app}\n`);
    const r = update();
    expect(r.code).toBe(1);
    expect(r.err).toContain(`could not pull ${app}`);
    expect(r.calls).toContain("images-for v1.26.0");
    expect(r.calls.some((c) => c.includes("pg_dump"))).toBe(false);
    expect(env(dir()).PROJECTS_VERSION).toBe("v1.25.0");
    expect(r.calls.some((c) => c.startsWith("compose up"))).toBe(false);
  });

  test("an own image given with --image goes into .env, and the update names the image it replaced", () => {
    const r = update([
      "--no-backup",
      "--image",
      "registry.example.com/mine/projects",
      "--tag",
      "v1.26.0-mine.1",
    ]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(env(dir()).PROJECTS_IMAGE).toBe(
      "registry.example.com/mine/projects",
    );
    expect(r.out).toContain(
      "updated from v1.25.0 (harbor.fazer.ai/projects-pro/projects) to v1.26.0-mine.1 (registry.example.com/mine/projects)",
    );
  });

  test("an update whose app does not start has already told the tag and image to go back to", () => {
    writeFileSync(join(fake, "up-fails"), "");
    const r = update([
      "--no-backup",
      "--image",
      "registry.example.com/mine/projects",
      "--tag",
      "v1.26.0-mine.1",
    ]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("the services did not become healthy");
    expect(env(dir()).PROJECTS_VERSION).toBe("v1.26.0-mine.1");
    expect(r.out).not.toContain("updated from");
    const before = r.out.indexOf(
      "in use before this update: v1.25.0 (harbor.fazer.ai/projects-pro/projects)",
    );
    expect(before).toBeGreaterThan(-1);
    expect(before).toBeLessThan(r.out.indexOf("applying v1.26.0-mine.1"));
  });

  // NOTE: fazer-ai/projects#1702. The command is run as printed, by a shell, as a person pastes it.
  describe("an update whose app does not start shows the command that goes back", () => {
    const shown = (err: string) => err.match(/^ {2}(bash .*)$/m)?.[1];
    const paste = (command: string | undefined) => {
      const file = join(root, "pasted.sh");
      writeFileSync(file, `${command}\n`);
      return run([], { script: file });
    };
    // NOTE: a release with its own compose.yaml and its own copy of the script, so what comes back is seen
    // and the update runs on a temporary copy, whose path must not be the one shown.
    const nextRelease = () => {
      for (const f of ["compose.yaml", "projects.sh"]) {
        const file = join(src, "deploy", f);
        writeFileSync(file, `${readFileSync(file, "utf8")}# v1.27.0\n`);
      }
      sh(["git", "commit", "-qam", "r3"], src);
      sh(["git", "tag", "v1.27.0"], src);
      sh(["git", "checkout", "-q", "v1.26.0"], src);
    };
    const composeOf = (tag: string) =>
      sh(["git", "show", `${tag}:deploy/compose.yaml`], src);
    const compose = () => readFileSync(join(dir(), "compose.yaml"), "utf8");
    const next = (extra: string[] = []) =>
      run(["update", "--version", "v1.27.0", "--dir", dir(), ...extra]);

    test("which puts back the files, the tag and the image, after a backup, and the next update is not refused", () => {
      nextRelease();
      const before = env(dir());
      writeFileSync(join(fake, "up-fails"), "");
      const failed = next([
        "--image",
        "registry.example.com/mine/projects",
        "--tag",
        "v1.27.0-mine.1",
      ]);
      expect(failed.code).toBe(1);
      expect(failed.out).toContain("running deploy/projects.sh of v1.27.0");
      expect(compose()).toBe(composeOf("v1.27.0"));
      expect(failed.err).toContain(
        "To go back to v1.25.0, which was in use before this update (the database keeps the migrations already applied):",
      );
      expect(shown(failed.err)).toBe(
        `bash ${join(realpathSync(src), "deploy", "projects.sh")} update --version v1.25.0 --image harbor.fazer.ai/projects-pro/projects --dir ${dir()}`,
      );
      rmSync(join(fake, "up-fails"));
      writeFileSync(join(fake, "calls"), "");
      const back = paste(shown(failed.err));
      expect(back.err).toBe("");
      expect(back.code).toBe(0);
      expect(back.calls.some((c) => c.includes("pg_dump"))).toBe(true);
      expect(compose()).toBe(composeOf("v1.25.0"));
      expect(env(dir())).toEqual(before);
      const again = next();
      expect(again.err).toBe("");
      expect(again.code).toBe(0);
      expect(env(dir()).PROJECTS_VERSION).toBe("v1.27.0");
    });

    test("with the tag and image of one's own build, and the options the update had", () => {
      const own = ["--image", "registry.example.com/mine/projects"];
      expect(
        update([...own, "--tag", "v1.26.0-mine.1", "--no-backup"]).code,
      ).toBe(0);
      nextRelease();
      writeFileSync(join(fake, "up-fails"), "");
      const failed = next([
        "--tag",
        "v1.27.0-mine.1",
        "--no-backup",
        "--backup-dir",
        join(root, "my dumps"),
      ]);
      const command = shown(failed.err);
      expect(command).toContain(
        "update --version v1.26.0 --tag v1.26.0-mine.1 --image registry.example.com/mine/projects --dir ",
      );
      expect(command).toEndWith(
        `--backup-dir ${join(root, "my")}\\ dumps --no-backup`,
      );
      rmSync(join(fake, "up-fails"));
      expect(paste(command).code).toBe(0);
      expect(env(dir()).PROJECTS_VERSION).toBe("v1.26.0-mine.1");
    });

    test("also when the services start and the app does not answer as healthy", () => {
      for (const answer of ["", '{"status":"error"}']) {
        writeFileSync(join(fake, "health"), answer);
        const failed = update(["--no-backup"]);
        expect(failed.code).toBe(1);
        expect(shown(failed.err)).toContain("update --version v1.25.0 --dir ");
        rmSync(join(fake, "health"));
        expect(paste(shown(failed.err)).code).toBe(0);
        expect(env(dir()).PROJECTS_VERSION).toBe("v1.25.0");
      }
    });

    test("never to a version that is not known to have run, like the one of an update that failed or was cut before", () => {
      nextRelease();
      writeFileSync(join(fake, "up-fails"), "");
      expect(shown(update(["--no-backup"]).err)).toContain("v1.25.0");
      const image = "harbor.fazer.ai/projects-pro/projects";
      for (const [state, offered] of [
        [`${image}:v1.26.0 restarting unhealthy 1 1`, false],
        [`${image}:v1.26.0 running starting 0`, false],
        [`${image}:v1.26.0 running unhealthy 0 1`, false],
        [`${image}:v1.26.0 created `, false],
        [`${image}:v1.26.0 exited unhealthy 1 1`, false],
        [`${image}:v1.26.0 exited `, false],
        [`${image}:v1.25.0 running healthy 0 0`, false],
        [`registry.example.com/mine:v1.26.0 running healthy 0 0`, false],
        [`${image}:v1.26.0 running healthy 1 0`, true],
        [`${image}:v1.26.0 exited unhealthy 1 0`, true],
        // NOTE: healthy until it was stopped: it answers 503 while it ends.
        [`${image}:v1.26.0 exited unhealthy 0 0 1`, true],
        [`${image}:v1.26.0 running `, true],
      ] as const) {
        writeFileSync(join(fake, "app-state"), `${state}\n`);
        const { err } = next(["--no-backup"]);
        expect(err).toContain("the services did not become healthy");
        expect([state, shown(err) !== undefined]).toEqual([state, offered]);
        expect(
          err.includes(
            "v1.26.0 was in .env before this update, but it is not known to have run here",
          ),
        ).toBe(!offered);
        const file = join(dir(), ".env");
        writeFileSync(
          file,
          readFileSync(file, "utf8").replace(
            "PROJECTS_VERSION=v1.27.0",
            "PROJECTS_VERSION=v1.26.0",
          ),
        );
      }
    });

    test("not when it only finishes one already in .env, which does not know the version before", () => {
      writeFileSync(join(fake, "up-fails"), "");
      expect(shown(update(["--no-backup"]).err)).toBeDefined();
      const again = update(["--no-backup"]);
      expect(again.code).toBe(1);
      expect(again.err).toContain("the services did not become healthy");
      expect(again.err).not.toContain("go back");
    });

    test("on the Free, by the script it ran, in a folder with a space in its name", () => {
      const folder = join(home, "my projects");
      const script = join(root, "free tools", "projects.sh");
      mkdirSync(join(root, "free tools"));
      writeFileSync(script, readFileSync(SCRIPT));
      mkdirSync(join(fake, "raw"));
      for (const f of FILES)
        writeFileSync(join(fake, "raw", f), readFileSync(join(DEPLOY, f)));
      const args = (version: string) => ["--version", version, "--dir", folder];
      expect(
        run(
          ["install", ...args("v1.25.0"), "--domain", "projects.example.com"],
          { script },
        ).code,
      ).toBe(0);
      writeFileSync(join(fake, "up-fails"), "");
      const failed = run(["update", ...args("v1.26.0"), "--no-backup"], {
        script,
      });
      expect(shown(failed.err)).toBe(
        `bash ${realpathSync(script).replace(" ", "\\ ")} update --version v1.25.0 --dir ${folder.replace(" ", "\\ ")} --no-backup`,
      );
      rmSync(join(fake, "up-fails"));
      expect(paste(shown(failed.err)).code).toBe(0);
      expect(env(folder).PROJECTS_VERSION).toBe("v1.25.0");

      // NOTE: piped from curl, the script has no file to run again, so the command downloads it first.
      writeFileSync(join(fake, "raw", "projects.sh"), readFileSync(SCRIPT));
      writeFileSync(join(fake, "up-fails"), "");
      const piped = Bun.spawnSync(
        ["bash", "-s", "--", "update", ...args("v1.26.0"), "--no-backup"],
        { cwd: root, env: scriptEnv(), stdin: readFileSync(SCRIPT) },
      );
      const command = piped.stderr.toString().match(/^ {2}(curl .*)$/m)?.[1];
      expect(command).toBe(
        `curl -fsSL https://raw.example.test/fazer-ai/projects/v1.26.0/deploy/projects.sh -o ${home}/projects.sh.new && chmod +x ${home}/projects.sh.new && mv ${home}/projects.sh.new ${home}/projects.sh && bash ${home}/projects.sh update --version v1.25.0 --dir ${folder.replace(" ", "\\ ")} --no-backup`,
      );
      rmSync(join(fake, "up-fails"));
      // NOTE: the script of the backup cron, in use: a download cut partway leaves it as it is.
      const inUse = join(home, "projects.sh");
      writeFileSync(inUse, "in use");
      writeFileSync(join(fake, "curl-cut"), "");
      expect(paste(command).code).toBe(18);
      expect(readFileSync(inUse, "utf8")).toBe("in use");
      expect(env(folder).PROJECTS_VERSION).toBe("v1.26.0");
      rmSync(join(fake, "curl-cut"));
      rmSync(inUse);
      expect(paste(command).code).toBe(0);
      expect(env(folder).PROJECTS_VERSION).toBe("v1.25.0");
      expect(readFileSync(inUse, "utf8")).toBe(readFileSync(SCRIPT, "utf8"));
      expect(statSync(inUse).mode & 0o111).toBe(0o111);
      expect(existsSync(`${inUse}.new`)).toBe(false);
    });
  });

  test("the folder of a hint is quoted, so a name with a space pastes", () => {
    const folder = join(home, "my projects");
    const quoted = `cd ${folder.replace(" ", "\\ ")} && docker compose`;
    expect(install(folder).out).toContain(`  ${quoted} logs app | grep -o`);
    writeFileSync(join(fake, "up-fails"), "");
    const failed = run([
      "update",
      "--version",
      "v1.26.0",
      "--dir",
      folder,
      "--no-backup",
    ]);
    expect(failed.err).toContain(`finish with: ${quoted} up -d --wait`);
    const later = join(home, "for later");
    expect(install(later, ["--no-start"]).out).toContain(
      `cd ${later.replace(" ", "\\ ")} && docker compose up -d --wait`,
    );
  });

  test("an update already written to .env is finished by running it again, not reported as done", () => {
    expect(update(["--no-backup"]).code).toBe(0);
    writeFileSync(join(fake, "calls"), "");
    const r = update(["--no-backup"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("already on v1.26.0");
    expect(r.calls).toContain("compose up -d --wait --remove-orphans");
  });

  // NOTE: fazer-ai/projects#1027. An installation made before the variable has neither it nor a bucket.
  describe("how attachments run", () => {
    const forget = () => {
      const file = join(dir(), ".env");
      writeFileSync(
        file,
        readFileSync(file, "utf8").replace(/^ATTACHMENTS_ENABLED=.*\n/m, ""),
      );
    };
    const effective = (line: string) =>
      writeFileSync(
        join(fake, "config-yaml"),
        `services:\n  app:\n    environment:\n      ATTACHMENTS_S3_REGION: auto\n${line}      DATABASE_URL: postgres://projects:pw@postgres:5432/projects\n  postgres:\n    image: postgres\n`,
      );

    test("with no bucket and nothing said, the update writes ATTACHMENTS_ENABLED=false before it starts, and says so", () => {
      for (const line of [
        "",
        '      ATTACHMENTS_ENABLED: ""\n      ATTACHMENTS_S3_BUCKET: ""\n',
        "      ATTACHMENTS_S3_BUCKET: null\n",
      ]) {
        forget();
        effective(line);
        const r = update(["--no-backup"]);
        expect(r.code).toBe(0);
        expect(env(dir()).ATTACHMENTS_ENABLED).toBe("false");
        expect(r.out).toContain("wrote ATTACHMENTS_ENABLED=false to .env");
        writeFileSync(
          join(dir(), ".env"),
          readFileSync(join(dir(), ".env"), "utf8").replace(
            "PROJECTS_VERSION=v1.26.0",
            "PROJECTS_VERSION=v1.25.0",
          ),
        );
        for (const f of ["compose.yaml", "compose.caddy.yaml"])
          writeFileSync(
            join(dir(), f),
            sh(["git", "show", `v1.25.0:deploy/${f}`], src),
          );
      }
    });

    test("an update run again on the tag already in .env writes it too, before it starts", () => {
      expect(update(["--no-backup"]).code).toBe(0);
      forget();
      effective("");
      const r = update(["--no-backup"]);
      expect(r.code).toBe(0);
      expect(r.out).toContain("already on v1.26.0");
      expect(env(dir()).ATTACHMENTS_ENABLED).toBe("false");
    });

    for (const line of [
      "      ATTACHMENTS_S3_ENDPOINT: https://s3.example.com\n",
      "      ATTACHMENTS_S3_BUCKET: mine\n",
      "      ATTACHMENTS_S3_ACCESS_KEY_ID: id\n",
      "      ATTACHMENTS_S3_SECRET_ACCESS_KEY: key\n",
      '      ATTACHMENTS_ENABLED: "true"\n',
      '      ATTACHMENTS_ENABLED: "false"\n',
    ])
      test(`an update leaves .env alone when the configuration already has ${line.trim().split(":")[0]} (${line.trim().split(" ")[1]})`, () => {
        forget();
        effective(line);
        const r = update(["--no-backup"]);
        expect(r.code).toBe(0);
        expect(env(dir()).ATTACHMENTS_ENABLED).toBeUndefined();
        expect(r.out).not.toContain("ATTACHMENTS_ENABLED");
      });
  });

  test("the preflight reads the compose.override.yaml that Compose loads by itself", () => {
    writeFileSync(join(dir(), "compose.override.yaml"), "services: {}\n");
    const r = update(["--no-backup"]);
    expect(r.code).toBe(0);
    const pre = r.calls.find(
      (c) =>
        c.includes(".release-v1.26.0/compose.yaml") &&
        c.endsWith("config --quiet"),
    );
    expect(pre).toContain("-f compose.override.yaml");
  });

  // NOTE: fazer-ai/projects#1391. A pipe holds 64 KB, so a writer with more than that to say is still
  // writing when a reader that found its line leaves.
  const OVER_A_PIPE = `${"x".repeat(99)}\n`.repeat(2_000);
  const files = () =>
    Object.fromEntries(
      readdirSync(dir())
        .filter((f) => !f.startsWith(".release-") && !f.includes(".v1."))
        .map((f) => [f, readFileSync(join(dir(), f), "utf8")]),
    );

  test("a configuration larger than a pipe holds is read to its end, and the backup is made", () => {
    writeFileSync(
      join(fake, "config-yaml"),
      `services:\n  app:\n    environment:\n      DATABASE_URL: postgres://projects:pw@postgres:5432/projects\n  postgres:\n    labels:\n${OVER_A_PIPE}`,
    );
    const r = update(["--backup-dir", join(root, "backups")]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(readdirSync(join(root, "backups"))).toHaveLength(1);
    expect(env(dir()).PROJECTS_VERSION).toBe("v1.26.0");
  });

  test("a configuration Compose refuses stops the backup with Compose's reason, changing nothing", () => {
    writeFileSync(join(fake, "config-fails"), "");
    const before = files();
    const r = run([
      "backup",
      "--dir",
      dir(),
      "--backup-dir",
      join(root, "backups"),
    ]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("required variable DOMAIN is missing a value");
    expect(r.err).toContain("docker compose config failed");
    expect(existsSync(join(root, "backups"))).toBe(false);
    expect(files()).toEqual(before);
  });

  test("a failure the script does not name says at which step it stopped, once, and an update changed nothing", () => {
    writeFileSync(join(root, "not-a-folder"), "");
    const before = files();
    const r = update(["--backup-dir", join(root, "not-a-folder", "backups")]);
    expect(r.code).not.toBe(0);
    expect(
      r.err.split("\n").filter((line) => line.startsWith("error: ")),
    ).toEqual([
      `error: stopped at "backing up the database" (exit code ${r.code})`,
    ]);
    expect(files()).toEqual(before);
    expect(r.calls.some((c) => c.startsWith("compose up"))).toBe(false);
  });

  test("a failure the script names is reported once, with no second line about the step", () => {
    writeFileSync(join(fake, "pull-fails"), "img:tag\n");
    writeFileSync(join(fake, "images"), "");
    const r = update();
    expect(r.code).toBe(1);
    expect(r.err).toBe("error: could not pull img:tag\n");
  });

  test("an update stopped between the files and the tag is finished by the same command", () => {
    writeFileSync(
      join(src, "deploy", "compose.yaml"),
      `${readFileSync(join(src, "deploy", "compose.yaml"), "utf8")}# v1.27.0\n`,
    );
    sh(["git", "commit", "-qam", "r3"], src);
    sh(["git", "tag", "v1.27.0"], src);
    copyFileSync(
      join(src, "deploy", "compose.yaml"),
      join(dir(), "compose.yaml"),
    );
    const r = run([
      "update",
      "--version",
      "v1.27.0",
      "--dir",
      dir(),
      "--no-backup",
    ]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(env(dir()).PROJECTS_VERSION).toBe("v1.27.0");
  });

  test("a long list of containers does not hide that the exported project is this folder's", () => {
    const legacy = join(home, "legacy");
    mkdirSync(legacy);
    for (const f of ["compose.yaml", ".env"])
      copyFileSync(join(dir(), f), join(legacy, f));
    writeFileSync(
      join(legacy, ".env"),
      readFileSync(join(legacy, ".env"), "utf8").replace(
        /^COMPOSE_PROJECT_NAME=.*\n/m,
        "",
      ),
    );
    writeFileSync(join(fake, "project-dirs"), `${legacy}\n${OVER_A_PIPE}`);
    const r = run(
      ["backup", "--dir", legacy, "--backup-dir", join(root, "backups")],
      { env: { COMPOSE_PROJECT_NAME: "other" } },
    );
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
  });

  test("a long list of projects does not hide the one an install would write over", () => {
    writeFileSync(join(fake, "projects"), `another\n${OVER_A_PIPE}`);
    const r = install(join(home, "another"));
    expect(r.code).toBe(1);
    expect(r.err).toContain("already has a Compose project named another");
  });

  test("backup refuses when the app's effective DATABASE_URL is another database, changing nothing", () => {
    writeFileSync(
      join(fake, "config-yaml"),
      "services:\n  app:\n    environment:\n      DATABASE_URL: postgres://u:pw@db.example.com:5432/projects\n",
    );
    const r = update();
    expect(r.code).toBe(1);
    expect(r.err).toContain("not the postgres service of this folder");
    expect(r.err).toContain("run again with --no-backup");
    // NOTE: `backup` itself has nothing to do without the backup.
    const alone = run(["backup", "--dir", dir()]);
    expect(alone.code).toBe(1);
    expect(alone.err).toContain("not the postgres service of this folder");
    expect(alone.err).not.toContain("--no-backup");
    expect(r.err).not.toContain("pw@");
    expect(r.calls.some((c) => c.includes("pg_dump"))).toBe(false);
    expect(env(dir()).PROJECTS_VERSION).toBe("v1.25.0");
  });

  test("backup refuses when the running app uses another database, whatever the config says now", () => {
    writeFileSync(join(fake, "running-app"), "appid\n");
    writeFileSync(
      join(fake, "app-env"),
      "PORT=3000\nDATABASE_URL=postgres://u:pw@db.example.com:5432/projects\n",
    );
    const r = update();
    expect(r.code).toBe(1);
    expect(r.err).toContain("the running app");
    expect(r.err).not.toContain("pw@");
    expect(r.calls.some((c) => c.includes("pg_dump"))).toBe(false);
    expect(env(dir()).PROJECTS_VERSION).toBe("v1.25.0");
  });

  test("backup goes ahead when the running app uses this folder's database", () => {
    writeFileSync(join(fake, "running-app"), "appid\n");
    writeFileSync(
      join(fake, "app-env"),
      "DATABASE_URL=postgres://projects:pw@postgres:5432/projects\n",
    );
    const r = update(["--backup-dir", join(root, "backups")]);
    expect(r.code).toBe(0);
    expect(r.calls.some((c) => c.includes("pg_dump"))).toBe(true);
  });

  test("an exported COMPOSE_PROJECT_NAME that disagrees with .env stops an update before anything", () => {
    const r = run(
      ["update", "--version", "v1.26.0", "--dir", dir(), "--no-backup"],
      { env: { COMPOSE_PROJECT_NAME: "other" } },
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain(
      "COMPOSE_PROJECT_NAME is exported in this shell with a value other",
    );
    expect(env(dir()).PROJECTS_VERSION).toBe("v1.25.0");
  });

  test("the same tag with another --image is refused, not reported as done", () => {
    expect(update(["--no-backup"]).code).toBe(0);
    const r = update([
      "--no-backup",
      "--image",
      "registry.example.com/team/projects",
    ]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("another --tag");
    expect(env(dir()).PROJECTS_IMAGE).not.toBe(
      "registry.example.com/team/projects",
    );
  });

  test("backs up, then applies an own image tag, keeping no copy of the files in use", () => {
    const r = update([
      "--tag",
      "v1.26.0-mine.1",
      "--backup-dir",
      join(root, "backups"),
    ]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(env(dir()).PROJECTS_VERSION).toBe("v1.26.0-mine.1");
    expect(r.out).toContain("updated from v1.25.0 to v1.26.0-mine.1");
    expect(r.out).not.toContain("rollback");
    expect(
      readdirSync(dir()).filter(
        (f) => f.startsWith(".") && f !== ".env" && f !== ".env.example",
      ),
    ).toEqual([]);
    const dumps = readdirSync(join(root, "backups"));
    expect(dumps).toHaveLength(1);
    expect(
      readFileSync(join(root, "backups", dumps[0] as string), "utf8"),
    ).toBe("DUMP\n");
    const dump = r.calls.findIndex((c) => c.includes("pg_dump"));
    const up = r.calls.findIndex((c) => c.startsWith("compose up"));
    expect(dump).toBeGreaterThan(-1);
    expect(up).toBeGreaterThan(dump);
    // NOTE: the Caddyfile changed in v1.26.0 and stays the person's.
    expect(readFileSync(join(dir(), "Caddyfile"), "utf8")).toBe(
      sh(["git", "show", "v1.25.0:deploy/Caddyfile"], src),
    );
    expect(existsSync(join(dir(), ".release-v1.26.0-mine.1"))).toBe(false);
  });

  test("no file holding a secret is left outside .gitignore and .dockerignore after install and update, in a clone's deploy/ too", () => {
    // NOTE: an installation made the old way inside the clone's deploy/ (docs/self-hosting.md) sits in
    // the build context and in the repository, so every file there with a secret must be ignored by both.
    const inClone = join(src, "deploy");
    for (const f of [".env", "compose.yaml", "compose.caddy.yaml", "Caddyfile"])
      copyFileSync(join(dir(), f), join(inClone, f));
    expect(update(["--no-backup"]).code).toBe(0);
    const again = run([
      "update",
      "--version",
      "v1.26.0",
      "--dir",
      inClone,
      "--no-backup",
    ]);
    expect(again.err).toBe("");
    expect(again.code).toBe(0);
    const secrets = ["POSTGRES_PASSWORD", "JWT_SECRET", "ENCRYPTION_KEY"].map(
      (k) => env(dir())[k] as string,
    );
    expect(secrets.every((s) => s.length >= 32)).toBe(true);
    const holding: string[] = [];
    for (const d of [dir(), inClone])
      for (const f of readdirSync(d, { recursive: true }) as string[]) {
        const path = join(d, f);
        if (!statSync(path).isFile()) continue;
        const text = readFileSync(path, "utf8");
        if (secrets.some((s) => text.includes(s))) holding.push(`deploy/${f}`);
      }
    expect(holding).toContain("deploy/.env");
    // NOTE: env_set writes .env through a temporary .env.XXXXXX beside it, left behind by a cut run.
    for (const rel of [...holding, "deploy/.env.Ab12Cd"]) {
      expect({ rel, git: gitIgnored(rel) }).toEqual({ rel, git: true });
      expect({ rel, docker: dockerIgnored(rel) }).toEqual({
        rel,
        docker: true,
      });
    }
    expect(dockerIgnored("deploy/.env.example")).toBe(false);
    expect(gitIgnored("deploy/.env.example")).toBe(false);
  });
});
