import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  collectDependencyNotices,
  DEPENDENCY_NOTICES_FILE,
  type DependencyNotice,
} from "@/../scripts/lib/dependency-notices";
import logger from "@/api/lib/logger";

// NOTE: production reads the list `bun run build` wrote (build.ts), once; anywhere else it is
// read from node_modules on every call, so a dependency added under `bun dev` shows without a
// build or a restart. A production server started without a build has no list: it answers an
// empty one, which the page reports as "generated when the app is built", and logs why.
let cached: DependencyNotice[] | null = null;

export function loadDependencyNotices(
  production: boolean,
  root: string = process.cwd(),
): DependencyNotice[] {
  if (!production) return collectDependencyNotices(root);
  if (cached) return cached;
  try {
    cached = JSON.parse(
      readFileSync(join(root, DEPENDENCY_NOTICES_FILE), "utf8"),
    ) as DependencyNotice[];
  } catch (error) {
    logger.warn(
      { err: error, file: DEPENDENCY_NOTICES_FILE },
      "dependency notices missing: run `bun run build` before `bun start`",
    );
    cached = [];
  }
  return cached;
}

export function resetDependencyNoticesCache(): void {
  cached = null;
}
