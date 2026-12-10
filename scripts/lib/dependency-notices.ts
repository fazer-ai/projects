import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface DependencyNotice {
  name: string;
  version: string;
  license: string;
}

// NOTE: where build.ts leaves the list for the production server, relative to the project root.
// Under generated/, which the release image copies and .gitignore leaves out.
export const DEPENDENCY_NOTICES_FILE = "generated/dependency-notices.json";

type LicenseField = string | { type?: string } | undefined;

function licenseOf(pkg: {
  license?: LicenseField;
  licenses?: { type?: string }[];
}): string {
  if (typeof pkg.license === "string") return pkg.license;
  if (pkg.license?.type) return pkg.license.type;
  // NOTE: the pre-SPDX array (`licenses: [{type}]`), still in some published packages.
  const types = (pkg.licenses ?? []).map((l) => l.type).filter(Boolean);
  return types.join(" OR ");
}

// NOTE: the licence notices of the About page (Settings > About), read from what is installed,
// so the list follows package.json without anyone editing it. Only the direct production
// dependencies: devDependencies never reach the shipped app, and the transitive tree is the
// direct packages' own business, listed in their notices. The version is the installed one, not
// the range package.json asks for. A dependency that is not installed throws, naming it, because
// a list with a hole would look complete. build.ts writes the result to DEPENDENCY_NOTICES_FILE
// and the API serves it (src/api/features/about); a project that drops the credit deletes this
// file with them (docs/pwa.md).
export function collectDependencyNotices(root: string): DependencyNotice[] {
  const manifest = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  ) as { dependencies?: Record<string, string> };
  return Object.keys(manifest.dependencies ?? {})
    .sort()
    .map((name) => {
      let pkg: {
        version?: string;
        license?: LicenseField;
        licenses?: { type?: string }[];
      };
      try {
        pkg = JSON.parse(
          readFileSync(
            join(root, "node_modules", name, "package.json"),
            "utf8",
          ),
        );
      } catch (error) {
        throw new Error(
          `dependency-notices: ${name} is in package.json but not installed (run bun install)`,
          { cause: error },
        );
      }
      return { name, version: pkg.version ?? "", license: licenseOf(pkg) };
    });
}
