// NOTE: fazer-ai/projects#450. A search that is a task's number finds that task: `412`, `#412`, or a
// link to it (`https://projects.fazer.ai/t/412`, `/t/412`, `/org/t/412`), surrounding spaces
// ignored. Anything else (`tarefa 412`, `##412`) is only text. Past the signed-bigint range, or 0,
// names no task. A link carries the slug it was written with (#647, S4c): the caller decides
// whether that is its organization (`addressIsOf`).

import { type AppPath, appPathOf } from "@/shared/references";

const BIGINT_MAX = 9_223_372_036_854_775_807n;
const BARE = /^#?(\d{1,19})$/;
const LINK = /^(?:https?:\/\/[^\s/]+)?(\/[^\s?#]+?)(?:[?#]\S*)?$/;

export type TaskInSearch = {
  number: bigint;
  // NOTE: null for a bare number, which is always the caller's organization's.
  link: AppPath | null;
};

function inRange(digits: string): bigint | null {
  const number = BigInt(digits);
  return number > 0n && number <= BIGINT_MAX ? number : null;
}

export function taskInSearch(text: string): TaskInSearch | null {
  const trimmed = text.trim();
  const bare = BARE.exec(trimmed)?.[1];
  if (bare) {
    const number = inRange(bare);
    return number === null ? null : { number, link: null };
  }
  const pathname = LINK.exec(trimmed)?.[1];
  if (!pathname) return null;
  // NOTE: what follows the number is a sub-route (`/t/412/edit`) or nothing, as before.
  const path = appPathOf(
    pathname.replace(/^(\/(?:[^/]+\/)?t\/\d{1,19})\/.*$/, "$1"),
  );
  if (path?.kind !== "task") return null;
  const number = inRange(path.id);
  return number === null ? null : { number, link: path };
}
