#!/usr/bin/env bash
# fazer.ai projects on one server: install, HTTPS, update and backup.
#
# Guide: https://docs.fazer.ai/docs/projects/self-hosted (docs/site/*/self-hosted/ in this repository).
# The pages for people run this script; the runbook for agents (agent.mdx) can run it too. Each
# command stops at its first problem, before it changes anything it cannot put back, and says why.
#
#   projects.sh install --version vX.Y.Z --domain projects.example.com [--caddy] [--image NAME] [--tag TAG] [--port N] [--no-start]
#   projects.sh https
#   projects.sh update --version vX.Y.Z [--tag TAG] [--image NAME] [--no-backup]
#   projects.sh backup
#   projects.sh check-backup FILE
#
# Every command takes --dir (default ~/projects), the folder that holds compose.yaml and .env.
#
# Where the files of a release come from: run from a clone of the source (the Pro clone, or a clone of
# the Free), this script reads `deploy/` of the release tag from that clone (`git show <tag>:deploy/...`),
# and then runs the copy of itself from that tag, so a release is always installed by its own script.
# Run from anywhere else (piped from curl), it downloads them from the Free's public repository.
#
# Bash 3.2 or newer, so the tests run on a Mac too: no associative arrays, no `sed -i`, no `mv -T`.

set -euo pipefail

FILES="compose.yaml compose.caddy.yaml Caddyfile .env.example"
FREE_IMAGE="ghcr.io/fazer-ai/projects"
PRO_IMAGE="harbor.fazer.ai/projects-pro/projects"
RAW_URL="${PROJECTS_RAW_URL:-https://raw.githubusercontent.com/fazer-ai/projects}"
SECRETS="POSTGRES_PASSWORD JWT_SECRET ENCRYPTION_KEY"

# NOTE: a command that fails with no `die` of its own ends the script by `set -e`, in silence when its
# error went to /dev/null (fazer-ai/projects#1391). `stopped`, run by the EXIT trap, says at which step.
# REPORTED is set wherever the reason was already printed: by `die`, by a subshell's `die`, or by the
# release's own copy of this script. A write that fails here never changes the exit code.
STEP=""
REPORTED=""
stopped() {
  local where="before the first step"
  test "$1" -ne 0 && test -z "$REPORTED" || return 0
  test -z "$STEP" || where="at \"$STEP\""
  printf 'error: stopped %s (exit code %s)\n' "$where" "$1" >&2 || true
}

# NOTE: what this run made and nobody keeps, removed by the EXIT trap however the script ends: files with
# the secrets or part of the database (fazer-ai/projects#1399), the install's folder, the update's copy of
# the release, check-backup's container. They are globals because a command that fails inside a function ends it, and its locals,
# before the trap runs. A file already moved to its place is a path that no longer exists. The removal
# comes before `stopped`: with the terminal gone the message cannot be written, and nothing after it is
# sure to run.
TEMP_FILES=()
INSTALL_TMP=""
RELEASE_DIR=""
CHECK_ID=""
# NOTE: while `https` is not sure Caddy runs, SWITCHING is set and ENV_BACK is the .env of before: a command
# cut there puts it back, and the services with it.
SWITCHING=""
ENV_BACK=""
finish() {
  local f
  # NOTE: before anything else. With the terminal gone bash still reports there the command the hangup
  # killed, and the SIGPIPE of that line, or a second Ctrl+C, would end the script between two removals.
  trap '' HUP INT TERM PIPE
  test -z "$ENV_BACK" || mv "$ENV_BACK" .env || SWITCHING=""
  # NOTE: the test, because an empty list is an unbound variable to `set -u` in bash 3.2 and 4.3.
  if test "${#TEMP_FILES[@]}" -gt 0; then
    for f in "${TEMP_FILES[@]}"; do rm -f "$f" || true; done
  fi
  test -z "$INSTALL_TMP" || rm -rf "$INSTALL_TMP" || true
  test -z "$RELEASE_DIR" || rm -rf "$RELEASE_DIR" || true
  test -z "$CHECK_ID" || docker rm -fv "$CHECK_ID" >/dev/null 2>&1 </dev/null || true
  if test -n "$SWITCHING"; then
    if dc up -d --wait --remove-orphans >/dev/null 2>&1; then
      printf 'error: stopped before Caddy was on: .env is back as it was and the services of before are running\n' >&2 || true
    else
      printf 'error: stopped before Caddy was on: .env is back as it was. Bring the services of before back with: cd %s && docker compose up -d --wait --remove-orphans\n' "$(quoted_dir)" >&2 || true
    fi
  fi
  stopped "$1"
}
die() {
  REPORTED=1
  printf 'error: %s\n' "$*" >&2
  exit 1
}
say() { printf '%s\n' "$*"; }
step() {
  STEP="$*"
  printf '\n==> %s\n' "$*"
}

# NOTE: whether stdin has a line equal to one of the arguments. It reads to the end: under `pipefail`, a
# reader that leaves at its match (`grep -q`, `head`, awk's `exit`) stops a writer with more than a pipe
# holds, and the match counts as a failure (fazer-ai/projects#1391).
has_line() {
  awk 'BEGIN { for (i = 1; i < ARGC; i++) { want[ARGV[i]]; delete ARGV[i] } } $0 in want { found = 1 } END { exit !found }' "$@"
}

# NOTE: stdin is never handed to docker. Piped from curl, this script IS stdin, and a
# `docker compose exec` that read it would swallow the rest of the script.
dc() { docker compose "$@" </dev/null; }

# NOTE: the installation's folder as a command to paste takes it, a space in its name included.
quoted_dir() { printf '%q' "$DIR"; }

# NOTE: the app log holds the one-time /setup token until the first account exists, and an agent's
# output is a log of its own, so every hint that sends someone to the log hides the token.
LOGS_HINT="docker compose logs app | sed 's/token=[A-Za-z0-9_-]*/token=REDACTED/g'"

usage() {
  sed -n '8,14p' "${BASH_SOURCE[0]:-/dev/null}" 2>/dev/null | sed 's/^# \{0,1\}//'
  REPORTED=1
  exit "${1:-0}"
}

# --- .env ---------------------------------------------------------------------------------------------

# NOTE: the value of KEY in FILE, from the last `KEY=` line; empty when there is none.
env_get() {
  local key=$1 file=${2:-.env}
  test -f "$file" || return 0
  awk -v k="$key" 'index($0, k "=") == 1 { v = substr($0, length(k) + 2) } END { print v }' "$file"
}

# NOTE: sets KEY in FILE: the first `KEY=` or `# KEY=` line becomes `KEY=VALUE` and later `KEY=` lines
# go, so the file never holds two values. Written to a copy and moved, keeping the file's mode.
env_set() {
  local key=$1 value=$2 file=${3:-.env} tmp
  tmp=$(mktemp "$file.XXXXXX")
  TEMP_FILES+=("$tmp")
  KEY="$key" VALUE="$value" awk '
    BEGIN { k = ENVIRON["KEY"]; v = ENVIRON["VALUE"] }
    index($0, k "=") == 1 || index($0, "# " k "=") == 1 {
      if (!done) { print k "=" v; done = 1 }
      next
    }
    { print }
    END { if (!done) print k "=" v }
  ' "$file" >"$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$file"
}

# --- Where the files come from ------------------------------------------------------------------------

SCRIPT_PATH=""
REPO=""
detect_source() {
  if test -n "${PROJECTS_SOURCE:-}"; then
    REPO=$PROJECTS_SOURCE
    return
  fi
  local src=${BASH_SOURCE[0]:-}
  test -n "$src" && test -f "$src" || return 0
  SCRIPT_PATH=$(cd "$(dirname "$src")" && pwd -P)/$(basename "$src")
  local top
  top=$(git -C "$(dirname "$SCRIPT_PATH")" rev-parse --show-toplevel 2>/dev/null) || return 0
  test "$top/deploy" = "$(dirname "$SCRIPT_PATH")" && REPO=$top
  return 0
}

default_image() {
  if test -n "$REPO" && git -C "$REPO" remote get-url origin 2>/dev/null | grep -q 'projects-pro'; then
    say "$PRO_IMAGE"
  else
    say "$FREE_IMAGE"
  fi
}

fetch_tag() {
  local version=$1
  test -n "$REPO" || return 0
  git -C "$REPO" fetch -q origin tag "$version" 2>/dev/null || true
  git -C "$REPO" rev-parse -q --verify "refs/tags/$version" >/dev/null ||
    die "the tag $version is not in $REPO (git -C $REPO fetch --tags, and check the version)"
}

# NOTE: one file of deploy/ at VERSION, to OUT. Fails on an empty answer too, so a proxy's error
# page or a cut download never becomes a compose file.
fetch_file() {
  local version=$1 name=$2 out=$3 listed
  if test -n "$REPO"; then
    listed=$(git -C "$REPO" ls-tree --full-tree --name-only "$version" "deploy/$name") ||
      die "could not read $version of $REPO (git -C $REPO fsck)"
    test -n "$listed" || die "deploy/$name is not in $version of $REPO"
    git -C "$REPO" show "$version:deploy/$name" >"$out" ||
      die "could not read deploy/$name of $version from $REPO (git -C $REPO fsck, and check the disk)"
  else
    curl -fsSL --retry 3 "$RAW_URL/$version/deploy/$name" -o "$out" ||
      die "could not download deploy/$name of $version from $RAW_URL"
  fi
  test -s "$out" || die "deploy/$name of $version came empty"
}

# NOTE: the release's own copy of this script runs the command, so an update is applied by the logic
# of the version it installs. PROJECTS_SH_PINNED stops the second hop.
run_pinned() {
  local version=$1
  shift
  test -n "$REPO" && test -z "${PROJECTS_SH_PINNED:-}" || return 0
  fetch_tag "$version"
  git -C "$REPO" cat-file -e "$version:deploy/projects.sh" 2>/dev/null || return 0
  if git -C "$REPO" show "$version:deploy/projects.sh" | cmp -s - "$SCRIPT_PATH"; then
    return 0
  fi
  local tmp rc=0
  tmp=$(mktemp "${TMPDIR:-/tmp}/projects-sh.XXXXXX")
  TEMP_FILES+=("$tmp")
  git -C "$REPO" show "$version:deploy/projects.sh" >"$tmp" ||
    die "could not read deploy/projects.sh of $version from $REPO (git -C $REPO fsck, and check the disk)"
  say "running deploy/projects.sh of $version"
  PROJECTS_SH_PINNED=1 PROJECTS_SOURCE=$REPO bash "$tmp" "$@" || rc=$?
  REPORTED=1
  exit "$rc"
}

# --- Checks -------------------------------------------------------------------------------------------

need() {
  local cmd
  for cmd in "$@"; do
    command -v "$cmd" >/dev/null 2>&1 || die "$cmd is not installed on this server"
  done
}

check_docker() {
  need docker
  docker info >/dev/null 2>&1 </dev/null ||
    die "docker is not running, or this user cannot use it (root, or a member of the docker group)"
  local v
  v=$(docker compose version --short 2>/dev/null </dev/null) || die "the Docker Compose plugin is missing"
  v=${v#v}
  local major=${v%%.*} rest=${v#*.}
  local minor=${rest%%.*}
  if test "$major" -lt 2 2>/dev/null || { test "$major" -eq 2 && test "$minor" -lt 24; }; then
    die "Docker Compose $v is older than 2.24"
  fi
}

check_version() {
  printf '%s' "$1" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$' ||
    die "the version must be a release tag like v1.25.0, not \"$1\""
}

check_tag() {
  printf '%s' "$1" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$' ||
    die "the image tag must look like v1.25.0 or v1.25.0-mine.1, not \"$1\""
  case $1 in latest | main | master) die "the image tag cannot be $1" ;; esac
  # NOTE: the files of deploy/ come from VERSION, and the next update compares them with the release the
  # tag begins with, so an image built from another release is refused (fazer-ai/projects#1079).
  case $1 in
    "$VERSION" | "$VERSION"-*) ;;
    *) die "the image tag $1 is not of $VERSION: it must be $VERSION or start with $VERSION-" ;;
  esac
}

check_domain() {
  printf '%s' "$1" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$' ||
    die "the domain is the host alone, like projects.example.com, with no https:// and no path"
}

# NOTE: the Compose project's name from the folder, as Compose itself derives it.
project_from_dir() {
  basename "$1" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-'
}

in_dir() {
  test -d "$DIR" || die "$DIR does not exist (pass --dir with the folder of your installation)"
  cd "$DIR"
  test -f compose.yaml && test -f .env || die "$DIR has no compose.yaml and .env"
  check_exported
}

# NOTE: the names a .env sets (`KEY=` lines).
env_keys() {
  awk -F= '/^[A-Za-z_][A-Za-z0-9_]*=/ { print $1 }' "${1:-.env}" | sort -u
}

# NOTE: fazer-ai/projects#1697. What the shell exported when the command was called, kept under another
# name (the release's own copy of this script inherits it too) before this script stops exporting it or
# assigns a variable of that name (DOMAIN).
keep_shell() {
  local k name value
  for k in "$@"; do
    name=PROJECTS_SHELL_$k
    test -z "${!name+set}" || continue
    value=$(printenv "$k") || continue
    export "$name=$value"
  done
}
shell_value() {
  local name=PROJECTS_SHELL_$1
  if test -n "${!name+set}"; then printf '%s' "${!name}"; else printenv "$1"; fi
}

# NOTE: from here on the docker compose calls take these from .env, as it is at each call. `export -n`, not
# unset: DOMAIN is also this script's own variable. What git, curl and docker read for themselves (a proxy, a
# CA) stays, even when a Compose file reads it too: the script's downloads need it.
drop_exports() {
  local k
  for k in "$@"; do
    case $k in PATH | HOME | DOCKER_* | *_PROXY | *_proxy | CURL_* | SSL_* | GIT_*) continue ;; esac
    keep_shell "$k"
    export -n "$k"
  done
}

# NOTE: the variables Compose takes from the person's shell with a value other than the .env of this folder's,
# or that .env does not set: a docker compose run there by hand would not follow .env.
shell_over_env() {
  local k value keys
  keys=$(env_keys)
  for k in $(printf '%s\n' COMPOSE_FILE COMPOSE_PROJECT_NAME $(compose_vars) | sort -u); do
    value=$(shell_value "$k") || continue
    if printf '%s\n' "$keys" | has_line "$k" && test "$value" = "$(env_get "$k")"; then continue; fi
    printf ' %s' "$k"
  done
}
warn_shell() {
  local names
  names=$(shell_over_env)
  test -z "$names" ||
    say "this shell exports variables that win over $DIR/.env in docker compose. Before running it here: unset$names"
}

# NOTE: a variable exported in the shell wins over .env in every docker compose call, so a value of an
# earlier installation (PROJECTS_VERSION, POSTGRES_PASSWORD) would run the wrong image or the wrong
# secrets while the script reports success. One that disagrees with .env stops the command, by name
# only. An exported COMPOSE_PROJECT_NAME on a folder whose .env names none (an installation started
# with it) is kept only when Docker says that project's containers were created from this folder.
# One that agrees with .env stops being exported: the command may change .env after this.
check_exported() {
  local k exported keys
  keys=$(env_keys)
  for k in $keys; do
    exported=$(shell_value "$k") || continue
    test "$exported" = "$(env_get "$k")" ||
      die "$k is exported in this shell with a value other than the one in $DIR/.env: unset it (unset $k) and run again"
  done
  # NOTE: a variable the Compose files read that .env leaves unset (DATABASE_URL commented out)
  # would be taken from the shell, pointing the app or the backup at another installation.
  for k in COMPOSE_FILE $(compose_vars); do
    printf '%s\n' "$keys" | has_line "$k" && continue
    shell_value "$k" >/dev/null || continue
    die "$k is exported in this shell and $DIR/.env sets none: unset it (unset $k) and run again"
  done
  # NOTE: only what Compose reads. COMPOSE_PROJECT_NAME without one in .env is the case below.
  drop_exports COMPOSE_FILE $(compose_vars)
  if printf '%s\n' "$keys" | has_line COMPOSE_PROJECT_NAME; then drop_exports COMPOSE_PROJECT_NAME; fi
  exported=$(printenv COMPOSE_PROJECT_NAME) || return 0
  test -z "$(env_get COMPOSE_PROJECT_NAME)" || return 0
  docker ps -a --filter "label=com.docker.compose.project=$exported" \
    --format '{{.Label "com.docker.compose.project.working_dir"}}' </dev/null 2>/dev/null |
    has_line "$DIR" "$(pwd -P)" ||
    die "COMPOSE_PROJECT_NAME is exported as $exported, which is not the Compose project of $DIR: unset it (unset COMPOSE_PROJECT_NAME) and run again"
}

# NOTE: the compose files Compose reads here: COMPOSE_FILE from .env, or compose.yaml plus the override
# it loads by itself (compose.override.yaml, or the .yml spelling).
override_file() {
  local o
  for o in compose.override.yaml compose.override.yml; do
    test ! -e "$o" || { say "$o"; return 0; }
  done
}

# The variables the Compose files given, or the ones of the current folder, interpolate (${NAME...}).
compose_vars() {
  local f
  (
    if test $# -eq 0; then
      IFS=:
      set -- $(compose_files)
    fi
    for f in "$@"; do test ! -f "$f" || cat "$f"; done
  ) | { grep -o '\${[A-Za-z_][A-Za-z0-9_]*' || true; } | cut -c3- | sort -u
}

compose_files() {
  local files
  files=$(env_get COMPOSE_FILE)
  if test -z "$files"; then
    files=compose.yaml
    test -z "$(override_file)" || files="$files:$(override_file)"
  fi
  say "$files"
}

# NOTE: what this script installs and updates: a .env that names its image. A folder from the guide
# before deploy/ existed has the image written in compose.yaml instead.
in_install() {
  in_dir
  # NOTE: in_dir let it through, so the containers are of this folder and of that name: unset, Compose would
  # take the folder's own name and miss them (fazer-ai/projects#1697).
  local name
  if name=$(printenv COMPOSE_PROJECT_NAME) && test -z "$(env_get COMPOSE_PROJECT_NAME)"; then
    die "this installation runs as the Compose project $name, a name that only this shell sets. Write COMPOSE_PROJECT_NAME=$name in $DIR/.env and run again"
  fi
  test -n "$(env_get PROJECTS_IMAGE)" ||
    die "this installation predates deploy/ (no PROJECTS_IMAGE in .env): this script does not update it yet, so keep updating it the way it was installed"
}

check_override_listed() {
  local files o
  files=$(env_get COMPOSE_FILE)
  o=$(override_file)
  if test -n "$o" && test -n "$files"; then
    case ":$files:" in
      *:"$o":*) ;;
      *) die "$o exists but COMPOSE_FILE in .env leaves it out, so Compose ignores it: add :$o at the end of COMPOSE_FILE" ;;
    esac
  fi
}

# NOTE: what an update that does not start adds to its error: the command that puts back the version in
# use before it, with that release's Compose files. Empty everywhere else.
GO_BACK=""
go_back_hint() {
  local base=$1 current=$2 image=$3 script cmd new first=""
  script=$SCRIPT_PATH
  # NOTE: an update on the release's own copy of this script (run_pinned) runs from a file already gone by then.
  test -z "$REPO" || script=$REPO/deploy/projects.sh
  # NOTE: piped from curl, this script has no file to run again. The one in the home folder may be there and in
  # use by the backup cron, so it is replaced only after a complete download, as the guides do.
  if test -z "$script"; then
    script=$HOME/projects.sh
    new=$(printf '%q' "$script.new")
    first="curl -fsSL $RAW_URL/$VERSION/deploy/projects.sh -o $new && chmod +x $new && mv $new $(printf '%q' "$script") && "
  fi
  cmd="${first}bash $(printf '%q' "$script") update --version $base"
  test "$current" = "$base" || cmd="$cmd --tag $current"
  if test "$current" != "$base" || test "$image" != "$(default_image)" || { test -n "$IMAGE" && test "$IMAGE" != "$image"; }; then
    cmd="$cmd --image $(printf '%q' "$image")"
  fi
  cmd="$cmd --dir $(printf '%q' "$DIR")"
  test -z "$BACKUP_DIR" || cmd="$cmd --backup-dir $(printf '%q' "$BACKUP_DIR")"
  test -z "$NO_BACKUP" || cmd="$cmd --no-backup"
  printf '\nTo go back to %s, which was in use before this update (the database keeps the migrations already applied)%s:\n  %s' "$current" "${first:+, download this script and run it}" "$cmd"
}

# NOTE: whether the version in .env is known to have run here: the app's container was made from that image and
# works, or worked before it was stopped. Docker marks a stopped one unhealthy, and the app answers 503 while
# it ends, so any of the checks Docker keeps (the last five) that passed tells. An update cut before it
# replaced the app, or that did not start, leaves in .env a version that never ran.
env_version_ran() {
  local image=$1 id state
  id=$(dc ps -a -q app 2>/dev/null) && test -n "$id" || return 1
  state=$(docker inspect --format '{{.Config.Image}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{range .State.Health.Log}} {{.ExitCode}}{{end}}{{end}}' "$id" </dev/null 2>/dev/null) ||
    return 1
  case $state in
    "$image running healthy"* | "$image running " | "$image exited "*" 0"*) return 0 ;;
    *) return 1 ;;
  esac
}

health() {
  local out
  out=$(dc exec -T app wget -qO- http://127.0.0.1:3000/api/health 2>/dev/null) ||
    die "the app did not answer /api/health ($LOGS_HINT)$GO_BACK"
  case $out in
    *'"status":"ok"'*) say "$out" ;;
    *) die "/api/health answered without \"status\":\"ok\": $out$GO_BACK" ;;
  esac
}

# NOTE: pulls only what is missing here, one image at a time, so the error names the image that failed. A
# release tag never moves, so an image already on this machine is the one to run, and an own build
# (`--tag`) or an image of the old format may exist only here. Arguments go to `docker compose` (an
# update reads the images of the release it is about to apply). The database's tag is the one that moves:
# see refresh_database.
pull_missing() {
  local images missing="" failed="" i
  images=$(docker compose "$@" config --images </dev/null) || die "docker compose config failed with this .env"
  for i in $images; do
    docker image inspect "$i" >/dev/null 2>&1 </dev/null || missing="$missing $i"
  done
  test -n "$missing" || return 0
  step "pulling$missing"
  for i in $missing; do
    docker pull -q "$i" >/dev/null </dev/null || failed="$failed $i"
  done
  test -n "$failed" || return 0
  case $failed in
    *harbor.fazer.ai/*) die "could not pull$failed: run the docker login that app.fazer.ai shows under Pro credential first" ;;
    *) die "could not pull$failed" ;;
  esac
}

# NOTE: fazer-ai/projects#1697. postgres:18-alpine moves with PostgreSQL's fixes, and pull_missing leaves an
# image that is already here as it is. Only a tag of one major (18, 18-alpine): a fixed version or a digest
# does not move, and `latest` may move to a major that does not open this data.
refresh_database() {
  local images i
  images=$(docker compose "$@" config --images </dev/null) || die "docker compose config failed with this .env"
  for i in $images; do
    printf '%s' "$i" | grep -Eq '(^|/)postgres(:[0-9]+(-[a-z0-9]+)?)$' || continue
    docker image inspect "$i" >/dev/null 2>&1 </dev/null || continue
    step "pulling $i again"
    docker pull -q "$i" >/dev/null </dev/null ||
      say "could not pull $i: going on with the one already on this server"
  done
}

start() {
  local names unset_first=""
  names=$(shell_over_env)
  test -z "$names" || unset_first="run \`unset$names\` (this shell exports them over .env) and "
  dc config --quiet || die "docker compose config failed with this .env"
  pull_missing
  step "starting"
  dc up -d --wait --remove-orphans ||
    die "the services did not become healthy${START_HINT-" (docker compose ps, $LOGS_HINT). After fixing the cause, ${unset_first}finish with: cd $(quoted_dir) && docker compose up -d --wait"}$GO_BACK"
  health
  warn_shell
}

# --- Commands -----------------------------------------------------------------------------------------

cmd_install() {
  test -n "$VERSION" || die "--version is required (the release tag, like v1.25.0)"
  test -n "$DOMAIN" || die "--domain is required (like projects.example.com)"
  check_version "$VERSION"
  check_domain "$DOMAIN"
  test -z "$OWN_TAG" || check_tag "$OWN_TAG"
  test -z "$PORT" || printf '%s' "$PORT" | grep -Eq '^[0-9]{1,5}$' || die "--port takes a port number"
  run_pinned "$VERSION" "${ARGS[@]}"
  check_docker
  need openssl
  test -n "$REPO" || need curl

  local project
  project=$(project_from_dir "$DIR")
  test -n "$project" || die "cannot name a Compose project after $DIR"

  step "checking that $DIR is a new installation"
  test ! -e "$DIR" || die "$DIR already exists. To update it, use \`projects.sh update\`; to install beside it, pass another --dir"
  local found
  found=$(docker compose ls -a -q </dev/null) || die "docker compose ls failed"
  if printf '%s\n' "$found" | has_line "$project"; then
    die "Docker already has a Compose project named $project: this server has an installation. Use \`projects.sh update\`, or another --dir"
  fi
  found=$(docker volume ls -q --filter "label=com.docker.compose.project=$project" </dev/null) ||
    die "docker volume ls failed"
  test -z "$found" || die "Docker has volumes of a Compose project named $project ($found): an earlier installation left its data. Nothing was changed"
  # A volume made by hand (docker volume create) carries no Compose label, and Compose would adopt it.
  found=$(docker volume ls -q </dev/null) || die "docker volume ls failed"
  found=$(printf '%s\n' "$found" | grep -Ex "${project}_(storage|postgres|caddy_data|caddy_config)" | tr '\n' ' ' || true)
  test -z "$found" || die "Docker has volumes named after $project (${found% }): an earlier installation left its data. Nothing was changed"

  step "downloading deploy/ of $VERSION"
  fetch_tag "$VERSION"
  local parent tmp
  parent=$(dirname "$DIR")
  mkdir -p "$parent"
  INSTALL_TMP=$(mktemp -d "$parent/.projects-install.XXXXXX")
  tmp=$INSTALL_TMP
  for f in $FILES; do
    fetch_file "$VERSION" "$f" "$tmp/$f"
  done

  step "writing .env"
  local image=${IMAGE:-$(default_image)}
  (umask 077 && cp "$tmp/.env.example" "$tmp/.env")
  chmod 600 "$tmp/.env"
  env_set PROJECTS_IMAGE "$image" "$tmp/.env"
  env_set PROJECTS_VERSION "${OWN_TAG:-$VERSION}" "$tmp/.env"
  env_set DOMAIN "$DOMAIN" "$tmp/.env"
  env_set COMPOSE_PROJECT_NAME "$project" "$tmp/.env"
  local secret
  for k in $SECRETS; do
    # NOTE: read before it is written: as an argument of env_set, a failure would leave an empty value.
    secret=$(openssl rand -hex 32) || secret=""
    printf '%s' "$secret" | grep -Eq '^[0-9a-f]{64}$' || die "openssl could not generate $k"
    env_set "$k" "$secret" "$tmp/.env"
  done
  if test -n "$PORT"; then
    env_set APP_PORT "$PORT" "$tmp/.env"
  fi
  if test -n "$CADDY"; then
    env_set COMPOSE_FILE "compose.yaml:compose.caddy.yaml" "$tmp/.env"
  fi
  # NOTE: a new installation runs with its new .env, whatever an earlier one exported in this shell.
  # The variables its Compose files read but .env leaves unset (DATABASE_URL) go too.
  drop_exports $(env_keys "$tmp/.env") COMPOSE_FILE $(cd "$tmp" && compose_vars)
  # NOTE: the images come down before the folder gets its name, so a failed pull (a missing docker
  # login) leaves nothing behind and the same command can simply run again.
  if test -z "$NO_START"; then
    (cd "$tmp" && pull_missing) || { REPORTED=1; exit 1; }
  fi
  chmod 755 "$tmp"
  mv "$tmp" "$DIR"
  INSTALL_TMP=""
  say "image $image:${OWN_TAG:-$VERSION}, domain $DOMAIN, three new secrets, in $DIR/.env (mode 600)"

  if test -n "$NO_START"; then
    (cd "$DIR" && warn_shell)
    say "not started (--no-start): cd $(quoted_dir) && docker compose up -d --wait"
    return 0
  fi
  cd "$DIR"
  start
  setup_hint
}

# NOTE: the one-time /setup link holds a token that works like a password until the first account
# exists, so it is printed only to a person at a terminal, never into a log or an agent's output.
setup_hint() {
  local domain url=""
  domain=$(env_get DOMAIN)
  step "installed"
  if test -t 1; then
    local i=0 token=""
    while test "$i" -lt 15; do
      token=$(dc logs app 2>/dev/null | grep -o 'setup?token=[A-Za-z0-9_-]*' | tail -1) || true
      test -n "$token" && break
      i=$((i + 1))
      sleep 1
    done
    test -n "$token" && url="https://$domain/$token"
  fi
  if test -n "$url"; then
    say "Create the administrator account at:"
    say "  $url"
  else
    say "Get the link that creates the administrator account with:"
    say "  cd $(quoted_dir) && docker compose logs app | grep -o 'setup?token=[A-Za-z0-9_-]*' | tail -1"
    say "and open https://$domain/ followed by what it prints."
  fi
}

# NOTE: what the caddy service publishes with the Compose files FILES, one `port protocol address` a line, as
# Compose resolves them, so an override that moves them is read too. No address is every address.
caddy_ports() {
  local config
  config=$(COMPOSE_FILE=$1 dc config) || die "docker compose config failed with Caddy on; nothing was changed"
  printf '%s\n' "$config" | awk '
    function flush() { if (port) print port, (proto ? proto : "tcp"), ip; port = proto = ip = "" }
    /^  caddy:$/ { a = 1; next }
    /^ ? ?[^ ]/ { flush(); a = 0 }
    !a { next }
    /^      - / { flush(); $1 = ""; $0 = $0 }
    { v = $2; gsub(/"/, "", v) }
    $1 == "published:" { port = v }
    $1 == "protocol:" { proto = v }
    $1 == "host_ip:" { ip = v }
    END { flush() }' | sort -u
}

# NOTE: whether something on this server listens on PORT PROTOCOL at ADDRESS, or at one that overlaps it:
# `ss` sees every address. Without it a connection to this machine sees the TCP ones that answer there.
port_taken() {
  local list flag=-ltn
  test "$2" = tcp || flag=-lun
  if list=$(ss "$flag" 2>/dev/null); then
    printf '%s\n' "$list" | awk -v port="$1" -v want="${3:-0.0.0.0}" '
      function every(x) { return x == "0.0.0.0" || x == "::" || x == "*" }
      {
        n = match($4, /:[0-9]+$/)
        if (!n || substr($4, n + 1) != port) next
        ip = substr($4, 1, n - 1)
        gsub(/[][]|%.*/, "", ip)
        if (every(want) || every(ip) || ip == want) f = 1
      }
      END { exit !f }'
  elif test "$2" = tcp; then
    (exec 3<>"/dev/tcp/${3:-127.0.0.1}/$1") 2>/dev/null
  else
    return 1
  fi
}

# NOTE: fazer-ai/projects#1079. Turning Caddy on recreates the app without the port another proxy reaches
# it at, so a port Caddy cannot have is found before that. A port that a container of this folder publishes
# (its Caddy, or the app itself) is this installation's own.
check_ports() {
  local port proto ip dirs
  while read -r port proto ip; do
    test -n "$port" || continue
    dirs=$(docker ps --filter "publish=$port/$proto" \
      --format '{{.Label "com.docker.compose.project.working_dir"}}' </dev/null) || die "docker ps failed"
    printf '%s\n' "$dirs" | has_line "$DIR" "$(pwd -P)" && continue
    port_taken "$port" "$proto" "$ip" || continue
    die "port $port ($proto) is in use by another program on this server, and Caddy needs it. Nothing was changed: stop that program, or keep it as the proxy in front of the app and leave Caddy off"
  done < <(printf '%s\n' "$1")
}

# NOTE: Caddy has no healthcheck, so `up --wait` is content with a container that ran for an instant, and one
# that refuses its Caddyfile restarts in a loop. It stays when it runs through three seconds. The time it
# started is compared too: between two restarts of the loop it is running for an instant, with the count of
# before (fazer-ai/projects#1697).
caddy_stays() {
  local id before after state='{{.State.Status}} {{.RestartCount}} {{.State.StartedAt}}'
  id=$(dc ps -a -q caddy) && test -n "$id" || return 1
  before=$(docker inspect --format "$state" "$id" </dev/null) || return 1
  sleep 3
  after=$(docker inspect --format "$state" "$id" </dev/null) || return 1
  test "$after" = "$before" || return 1
  case $after in "running "*) ;; *) return 1 ;; esac
}

# NOTE: only the app's own answer: a redirect or another server's page also answers at the domain.
answers_ready() {
  local out
  out=$(curl -sS --max-time 10 -w '\n%{http_code}' "$1" 2>/dev/null) || return 1
  test "${out##*$'\n'}" = 200 || return 1
  case ${out%$'\n'*} in *'"status":"ready"'*) ;; *) return 1 ;; esac
}

# NOTE: Caddy goes on without dropping a compose.override.yaml: Compose reads that file by itself
# only while COMPOSE_FILE is unset, so it is kept at the end of the list (fazer-ai/projects#1064).
cmd_https() {
  in_install
  check_docker
  need curl
  local files o before ports
  before=$(compose_files)
  files=$(compose_files)
  o=$(override_file)
  case ":$files:" in
    *:compose.caddy.yaml:*) ;;
    *) files=$(printf '%s' "$files" | awk -F: -v OFS=: '{ for (i = 1; i <= NF; i++) if ($i == "compose.yaml") { $i = $i ":compose.caddy.yaml" } print }') ;;
  esac
  case ":$files:" in *:compose.caddy.yaml:*) ;; *) files="$files:compose.caddy.yaml" ;; esac
  if test -n "$o"; then
    case ":$files:" in *:"$o":*) ;; *) files="$files:$o" ;; esac
  fi
  ports=$(caddy_ports "$files") || { REPORTED=1; exit 1; }
  check_ports "$ports"

  # NOTE: before .env changes, so an image that cannot be pulled changes nothing.
  if ! (export COMPOSE_FILE=$files; pull_missing); then
    REPORTED=1
    test "$files" = "$before" || printf 'Caddy was not turned on. Nothing was changed.\n' >&2
    exit 1
  fi

  local copy log=caddy-failed.log
  if test "$files" != "$before"; then
    copy=$(mktemp .env.XXXXXX)
    TEMP_FILES+=("$copy")
    cp -p .env "$copy"
    ENV_BACK=$copy
    SWITCHING=1
    START_HINT=""
  fi
  env_set COMPOSE_FILE "$files"
  say "COMPOSE_FILE=$files"
  # NOTE: `start` names its steps in a subshell, which this shell does not see when it is stopped there.
  STEP=starting
  # NOTE: every failure inside `start` is a `die`, since `set -e` is off in a command before `||`.
  if ! { (start) && caddy_stays; }; then
    test -n "$SWITCHING" ||
      die "Caddy or the app is not running (docker compose ps, docker compose logs caddy)"
    # NOTE: going back removes the containers and their logs, so they are kept in a file. Not printed: a
    # Caddyfile may hold credentials, and Caddy's error quotes it.
    rm -f "$log"
    (umask 077 && dc logs --tail 200 caddy app 2>&1 | sed 's/token=[A-Za-z0-9_-]*/token=REDACTED/g' >"$log") || true
    mv "$ENV_BACK" .env
    ENV_BACK=""
    step "going back to the services of before"
    local back=0
    dc up -d --wait --remove-orphans || back=1
    SWITCHING=""
    test "$back" = 0 ||
      die "Caddy did not start and .env is back as it was, but the services of before did not start either (docker compose ps, $LOGS_HINT). The logs of the failure are in $DIR/$log"
    die "Caddy did not start: .env is back as it was and the services of before are running. The logs of the failure are in $DIR/$log. After fixing the cause, run \`projects.sh https\` again"
  fi
  ENV_BACK=""
  SWITCHING=""
  local domain i=0
  domain=$(env_get DOMAIN)
  step "waiting for https://$domain"
  until answers_ready "https://$domain/api/health/ready"; do
    i=$((i + 1))
    test "$i" -lt 12 || die "https://$domain does not answer as this app yet: check that its DNS points at this server and ports 80 and 443 are open (docker compose logs caddy)"
    sleep 5
  done
  say "https://$domain answers"
}

backup_dir() { say "${BACKUP_DIR:-$HOME/projects-backups}"; }

# NOTE: refuses a DATABASE_URL that is not the postgres service of this folder; only its host, port and
# database are compared (no port is PostgreSQL's 5432), and nothing of it is printed.
check_bundled_db() {
  local url=${1%\"} hint=""
  url=${url#\"}
  # NOTE: only the update goes on without a backup.
  test "$CMD" != update || hint=": back that database up, then run again with --no-backup"
  case $url in
    *@postgres:5432/projects | *@postgres:5432/projects\?* | *@postgres/projects | *@postgres/projects\?*) ;;
    "") die "could not read the DATABASE_URL $2 runs with" ;;
    *) die "the DATABASE_URL $2 runs with is not the postgres service of this folder (database projects), whose backup this is not$hint" ;;
  esac
}

do_backup() {
  # NOTE: both the app that runs now (its container's environment) and the one the next start would
  # run (the effective config, where an override or .env may point elsewhere) must use this folder's
  # database, or the dump would be of a database the app does not use.
  local cid url config
  cid=$(dc ps -q app 2>/dev/null || true)
  if test -n "$cid"; then
    # NOTE: an inspect that fails leaves the address empty, which check_bundled_db refuses by name.
    url=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$cid" </dev/null 2>/dev/null |
      awk 'index($0, "DATABASE_URL=") == 1 && !n++ { print substr($0, 14) }') || url=""
    check_bundled_db "$url" "the running app"
  fi
  config=$(dc config) || die "docker compose config failed with this .env"
  url=$(printf '%s\n' "$config" |
    awk '/^  app:$/ { a = 1; next } /^  [^ ]/ { a = 0 } a && $1 == "DATABASE_URL:" && !n++ { print $2 }')
  check_bundled_db "$url" "the app's docker compose config"
  local dir tmp final
  dir=$(backup_dir)
  # NOTE: a folder that is already there keeps its mode, since other people may use it. The dump is 600.
  if test ! -d "$dir"; then
    (umask 077 && mkdir -p "$dir")
    chmod 700 "$dir"
  fi
  tmp=$(mktemp "$dir/.dump.XXXXXX")
  TEMP_FILES+=("$tmp")
  dc exec -T postgres pg_dump -Fc -U projects projects >"$tmp" ||
    die "pg_dump failed (is the postgres service running? docker compose ps)"
  test -s "$tmp" || die "pg_dump wrote nothing"
  final="$dir/projects-$(date +%Y-%m-%d-%H%M%S)-${tmp##*.}.dump"
  mv "$tmp" "$final"
  say "backup: $final"
  say "copy it, and a protected copy of $DIR/.env, off this server"
}

cmd_backup() {
  in_dir
  check_docker
  step "backing up the database"
  do_backup
}

cmd_check_backup() {
  test -n "$FILE" && test -f "$FILE" || die "pass the .dump file to check"
  check_docker
  step "restoring $FILE in a throwaway database"
  CHECK_ID=$(docker run -d --network none -e POSTGRES_PASSWORD=check postgres:18-alpine </dev/null) ||
    die "could not start a throwaway postgres"
  local id=$CHECK_ID
  local i=0
  until docker exec "$id" pg_isready -q -h 127.0.0.1 -U postgres </dev/null; do
    i=$((i + 1))
    test "$i" -lt 60 || die "the throwaway postgres did not start"
    sleep 1
  done
  docker exec "$id" createdb -U postgres projects_restore </dev/null
  docker exec -i "$id" pg_restore -U postgres -d projects_restore --no-owner --no-acl <"$FILE" ||
    die "pg_restore failed: this backup does not restore"
  docker exec "$id" psql -U postgres -d projects_restore -v ON_ERROR_STOP=1 -At \
    -c 'SELECT $$last migration: $$ || migration_name FROM _prisma_migrations ORDER BY finished_at DESC LIMIT 1' \
    -c 'SELECT $$people: $$ || count(*) FROM users WHERE kind = $$HUMAN$$' \
    -c 'SELECT $$tasks: $$ || count(*) FROM tasks' </dev/null || die "the restored copy cannot be read"
  say "the backup restores; the throwaway copy is removed"
}

# NOTE: fazer-ai/projects#1027. A release since then does not start in production without the
# attachments' bucket unless ATTACHMENTS_ENABLED=false says so. An installation that has neither runs
# without attachments today, so the update writes it down instead of leaving the app stopped. Read from
# the effective configuration, since a compose.override.yaml may be what sets the bucket. Any of the
# variables with a value is the operator's choice, and stays.
keep_attachments_off() {
  local config
  config=$(dc config) || die "docker compose config failed with this .env"
  if printf '%s\n' "$config" | awk '
    $1 ~ /^ATTACHMENTS_(ENABLED|S3_(ENDPOINT|BUCKET|ACCESS_KEY_ID|SECRET_ACCESS_KEY)):$/ &&
      $2 != "" && $2 != "\"\"" && $2 != "null" { found = 1 }
    END { exit !found }
  '; then
    return 0
  fi
  env_set ATTACHMENTS_ENABLED false
  say "no attachments bucket is set: wrote ATTACHMENTS_ENABLED=false to .env, so the app keeps running without attachments"
}

cmd_update() {
  test -n "$VERSION" || die "--version is required (the release tag, like v1.26.0)"
  check_version "$VERSION"
  test -z "$OWN_TAG" || check_tag "$OWN_TAG"
  run_pinned "$VERSION" "${ARGS[@]}"
  in_install
  check_docker
  test -n "$REPO" || need curl
  check_override_listed

  local target=${OWN_TAG:-$VERSION} current
  current=$(env_get PROJECTS_VERSION)
  if test "$current" = "$target"; then
    # NOTE: an update stopped after writing the tag (a start that failed, a cut connection) is
    # finished here, not reported as done.
    if test -n "$IMAGE" && test "$IMAGE" != "$(env_get PROJECTS_IMAGE)"; then
      die "already on $target with $(env_get PROJECTS_IMAGE): to switch to $IMAGE, build it under another --tag, so each tag names one image"
    fi
    say "already on $target in .env; checking that it runs"
    keep_attachments_off
    start
    rm -rf ".release-$target"
    return 0
  fi
  local base=${current%%-*}
  check_version "$base"

  step "downloading deploy/ of $VERSION"
  fetch_tag "$VERSION"
  local r=".release-$target"
  rm -rf "$r"
  RELEASE_DIR=$PWD/$r
  mkdir -p "$r/atual"
  for f in $FILES; do
    fetch_file "$VERSION" "$f" "$r/$f"
  done

  step "checking that compose.yaml and compose.caddy.yaml are the ones of $base"
  fetch_tag "$base"
  for f in compose.yaml compose.caddy.yaml; do
    fetch_file "$base" "$f" "$r/atual/$f"
    # NOTE: the target's own file is what an update cut between the files and the tag leaves, not an edit.
    if test -e "$f" && ! cmp -s "$f" "$r/atual/$f" && ! cmp -s "$f" "$r/$f"; then
      # NOTE: not printed: this output may be an agent's, and an edited file may hold a password, on
      # one line or in a block. The file of the version in use is saved beside it to compare locally.
      cp "$r/atual/$f" "$f.$base"
      die "$f was edited: $f.$base is the file of $base, compare them on the server (diff -u $f.$base $f). Move the change out of it: a variable goes to .env, a volume or an environment entry to compose.override.yaml. Then run the update again"
    fi
  done
  # NOTE: a Caddyfile may hold credentials (basic auth, a token for DNS), so it is not printed.
  if test -e Caddyfile && ! cmp -s Caddyfile "$r/Caddyfile"; then
    cp "$r/Caddyfile" "Caddyfile.$target"
    say "your Caddyfile stays; the one of $VERSION differs and is saved as Caddyfile.$target to compare"
  fi

  local files compose_args=(--project-directory .) f
  # NOTE: the same files start will read.
  files=$(compose_files)
  while IFS= read -r f; do
    if test -e "$r/$f"; then compose_args+=(-f "$r/$f"); else compose_args+=(-f "$f"); fi
  done < <(printf '%s\n' "$files" | tr ':' '\n')
  # NOTE: a variable only the new release's files read was not checked against .env, which does not set it.
  drop_exports $(compose_vars "$r/compose.yaml" "$r/compose.caddy.yaml")
  (
    export PROJECTS_VERSION=$target
    test -z "$IMAGE" || export PROJECTS_IMAGE=$IMAGE
    docker compose "${compose_args[@]}" config --quiet </dev/null || die "the compose files of $VERSION do not accept this .env"
    refresh_database "${compose_args[@]}"
    pull_missing "${compose_args[@]}"
  ) || { REPORTED=1; exit 1; }

  if test -z "$NO_BACKUP"; then
    step "backing up the database"
    do_backup
  fi

  # NOTE: no copy of the files in use: compose.yaml and compose.caddy.yaml were just checked to be
  # the release's own, a Caddyfile is never replaced, and .env only gets PROJECTS_VERSION (and
  # PROJECTS_IMAGE with --image), and ATTACHMENTS_ENABLED=false when nothing says how attachments run,
  # which an older release ignores. The values before are printed here, and in the command that goes
  # back when the new version does not start, since the closing line never comes then.
  local image_before
  image_before=$(env_get PROJECTS_IMAGE)
  say "in use before this update: $current ($image_before)"
  if env_version_ran "$image_before:$current"; then
    GO_BACK=$(go_back_hint "$base" "$current" "$image_before")
  else
    GO_BACK="
$current was in .env before this update, but it is not known to have run here, so it is not one to go back to. Find the last version that worked in the output of the earlier update, and pass it to projects.sh update --version."
  fi
  step "applying $target"
  test -e Caddyfile || cp "$r/Caddyfile" .
  cp "$r/compose.yaml" "$r/compose.caddy.yaml" "$r/.env.example" .
  keep_attachments_off
  test -z "$IMAGE" || env_set PROJECTS_IMAGE "$IMAGE"
  env_set PROJECTS_VERSION "$target"
  start
  if test -n "$IMAGE" && test "$IMAGE" != "$image_before"; then
    say "updated from $current ($image_before) to $target ($IMAGE)"
  else
    say "updated from $current to $target"
  fi
}

# --- Arguments ----------------------------------------------------------------------------------------

# NOTE: an exported COMPOSE_PROJECT_NAME or COMPOSE_FILE wins over the folder's .env and would point
# every docker compose call of this script at another installation. A new install drops them here,
# before it runs the release's own script; an existing one is checked by check_exported.
compose_selection() {
  keep_shell COMPOSE_PROJECT_NAME COMPOSE_FILE
  test "$CMD" = install || return 0
  unset COMPOSE_PROJECT_NAME COMPOSE_FILE
}

main() {
  CMD=${1:-}
  test -n "$CMD" || usage 1
  ARGS=("$@")
  shift
  keep_shell DOMAIN
  VERSION="" DOMAIN="" IMAGE="" OWN_TAG="" CADDY="" NO_START="" NO_BACKUP="" FILE="" BACKUP_DIR="" PORT=""
  DIR="$HOME/projects" DIR_GIVEN=""
  while test $# -gt 0; do
    case $1 in
      --version) VERSION=${2:-}; shift 2 ;;
      --domain) DOMAIN=${2:-}; shift 2 ;;
      --image) IMAGE=${2:-}; shift 2 ;;
      --tag) OWN_TAG=${2:-}; shift 2 ;;
      --dir) DIR=${2:-}; DIR_GIVEN=1; shift 2 ;;
      --backup-dir) BACKUP_DIR=${2:-}; shift 2 ;;
      --port) PORT=${2:-}; shift 2 ;;
      --caddy) CADDY=1; shift ;;
      --no-start) NO_START=1; shift ;;
      --no-backup) NO_BACKUP=1; shift ;;
      -h | --help) usage 0 ;;
      -*) die "unknown option $1 (projects.sh --help)" ;;
      *) test -z "$FILE" || die "unexpected argument $1"; FILE=$1; shift ;;
    esac
  done
  case $DIR in /*) ;; *) DIR="$(pwd)/$DIR" ;; esac
  DIR=${DIR%/}
  compose_selection
  detect_source
  case $CMD in
    install) cmd_install ;;
    https) cmd_https ;;
    update) cmd_update ;;
    backup) cmd_backup ;;
    check-backup) cmd_check_backup ;;
    -h | --help | help) usage 0 ;;
    *) die "unknown command $CMD (projects.sh --help)" ;;
  esac
}

trap 'finish "$?"' EXIT
main "$@"
