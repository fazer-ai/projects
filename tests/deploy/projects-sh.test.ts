import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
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
      *Labels*) cat "$F/label" ;;
      *Mounts*) cat "$F/mount" ;;
      *Config.Image*) cat "$F/app-image" ;;
      *Config.Env*) cat "$F/app-env" 2>/dev/null ;;
    esac
    exit 0 ;;
  run) echo throwaway; exit 0 ;;
  ps) cat "$F/project-dirs" 2>/dev/null; exit 0 ;;
  pull) grep -qx "$3" "$F/pull-fails" 2>/dev/null && exit 1; exit 0 ;;
  exec|rm) exit 0 ;;
  compose) shift ;;
  *) exit 0 ;;
esac
case "$*" in
  "version --short") echo 2.29.1 ;;
  "ls -a -q") cat "$F/projects" 2>/dev/null || true ;;
  *"config --quiet") test ! -e "$F/config-fails" ;;
  "config")
    cat "$F/config-yaml" 2>/dev/null ||
      printf 'services:\n  app:\n    environment:\n      DATABASE_URL: postgres://projects:pw@postgres:5432/projects\n  postgres:\n    image: postgres\n' ;;
  *"config --images")
    printf 'images-for %s\n' "\${PROJECTS_VERSION:-.env}" >> "$F/calls"
    cat "$F/compose-images" 2>/dev/null || echo "img:tag" ;;
  "config --format json") cat "$F/config-json" 2>/dev/null || true ;;
  "ps -a -q postgres") printf 'ps-project %s\n' "\${COMPOSE_PROJECT_NAME:-unset}" >> "$F/calls"; echo pgid ;;
  "ps -a -q app") echo appid ;;
  "ps -q app") cat "$F/running-app" 2>/dev/null || true ;;
  "exec -T app wget"*) echo '{"status":"ok","db":{"ok":true}}' ;;
  "up "*) printf 'up-project %s\nup-pw %s\nup-db %s\nup-cf %s\n' "\${COMPOSE_PROJECT_NAME:-unset}" "\${POSTGRES_PASSWORD:-unset}" "\${DATABASE_URL:-unset}" "\${COMPOSE_FILE:-unset}" >> "$F/calls" ;;
  "exec -T postgres pg_dump"*) echo DUMP ;;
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
case "$url" in https://projects.example.com/*) exit 0 ;; esac
if test -e "$F/curl-fails" && test "$(cat "$F/curl-fails")" = "$name"; then exit 22; fi
cp "$F/raw/$name" "$out"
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
      env: {
        PATH: `${join(root, "bin")}:${process.env.PATH}`,
        HOME: home,
        FAKE: fake,
        GIT_TERMINAL_PROMPT: "0",
        PROJECTS_RAW_URL: "https://raw.example.test/fazer-ai/projects",
        ...opts.env,
      },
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
  chmodSync(join(root, "bin", "docker"), 0o755);
  chmodSync(join(root, "bin", "curl"), 0o755);
  writeFileSync(join(fake, "images"), "img:tag\n");
  mkdirSync(join(root, "remote"));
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

describe("projects.sh https", () => {
  test("keeps a compose.override.yaml in COMPOSE_FILE, after the Caddy file", () => {
    const dir = join(home, "projects");
    expect(install().code).toBe(0);
    writeFileSync(join(dir, "compose.override.yaml"), "services: {}\n");
    const r = run(["https", "--dir", dir]);
    // NOTE: the HTTPS probe fails against the stand-in network; .env is written before it.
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

  test("an update already written to .env is finished by running it again, not reported as done", () => {
    expect(update(["--no-backup"]).code).toBe(0);
    writeFileSync(join(fake, "calls"), "");
    const r = update(["--no-backup"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("already on v1.26.0");
    expect(r.calls).toContain("compose up -d --wait --remove-orphans");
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

  test("backup refuses when the app's effective DATABASE_URL is another database, changing nothing", () => {
    writeFileSync(
      join(fake, "config-yaml"),
      "services:\n  app:\n    environment:\n      DATABASE_URL: postgres://u:pw@db.example.com:5432/projects\n",
    );
    const r = update();
    expect(r.code).toBe(1);
    expect(r.err).toContain("not the postgres service of this folder");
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
