import { forgejoKey, GITHUB_FORGE } from "@/shared/forge-files";
import { parsePositiveInt } from "@/shared/positive-int";

// NOTE: fazer-ai/projects#1235 (docs/forge-files.md). The OAuth apps through which each person
// connects their own forge account, so a link to a file opens it inside the task, read with the
// account of whoever opens it. Parsed from the environment with nothing else, like the attachments'
// settings. A forge with no app is off: no card, no row in Profile.

export interface ForgeApp {
  key: string;
  kind: "github" | "forgejo";
  label: string;
  // NOTE: the origin the forge's links carry and where its OAuth screens live.
  webOrigin: string;
  // NOTE: where its REST API answers (`https://api.github.com`, `<origin>/api/v1`).
  apiBase: string;
  clientId: string;
  clientSecret: string;
}

export interface ForgesConfig {
  apps: ForgeApp[];
  // NOTE: the largest file shown inside the task; a larger one shows only its link.
  maxBytes: number;
}

export const FORGE_FILE_DEFAULT_MAX_BYTES = 512_000;

function originOf(raw: string, name: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${name} must be an absolute URL, got "${raw}".`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`${name} must be an http(s) URL, got "${raw}".`);
  }
  return parsed.origin;
}

function pair(
  env: Record<string, string | undefined>,
  idName: string,
  secretName: string,
): { clientId: string; clientSecret: string } | null {
  const clientId = env[idName]?.trim() ?? "";
  const clientSecret = env[secretName]?.trim() ?? "";
  if (!clientId && !clientSecret) return null;
  if (!clientId || !clientSecret) {
    throw new Error(
      `${idName} and ${secretName} go together: set both, or neither to leave this forge off.`,
    );
  }
  return { clientId, clientSecret };
}

const FORGEJO_URL = /^FORGEJO_OAUTH_(\d+)_URL$/;

export function parseForgesConfig(
  env: Record<string, string | undefined>,
): ForgesConfig {
  const apps: ForgeApp[] = [];
  const github = pair(
    env,
    "GITHUB_OAUTH_CLIENT_ID",
    "GITHUB_OAUTH_CLIENT_SECRET",
  );
  if (github) {
    // NOTE: GITHUB_URL and GITHUB_API_URL exist for the integration suite and the verifier, which
    // run a fake GitHub; leave them empty in every real deploy.
    const webOrigin = originOf(
      env.GITHUB_URL?.trim() || "https://github.com",
      "GITHUB_URL",
    );
    const apiBase = (
      env.GITHUB_API_URL?.trim() || "https://api.github.com"
    ).replace(/\/+$/, "");
    originOf(apiBase, "GITHUB_API_URL");
    apps.push({
      key: GITHUB_FORGE,
      kind: "github",
      label: "GitHub",
      webOrigin,
      apiBase,
      ...github,
    });
  }
  const indexes = Object.keys(env)
    .map((name) => FORGEJO_URL.exec(name)?.[1])
    .filter((n): n is string => n !== undefined)
    .sort((a, b) => Number(a) - Number(b));
  const seen = new Set<string>();
  for (const n of indexes) {
    const urlName = `FORGEJO_OAUTH_${n}_URL`;
    const raw = env[urlName]?.trim() ?? "";
    if (!raw) continue;
    const webOrigin = originOf(raw, urlName);
    const host = new URL(webOrigin).host;
    if (seen.has(host)) {
      throw new Error(`${urlName} repeats the host ${host}.`);
    }
    seen.add(host);
    const creds = pair(
      env,
      `FORGEJO_OAUTH_${n}_CLIENT_ID`,
      `FORGEJO_OAUTH_${n}_CLIENT_SECRET`,
    );
    if (!creds) {
      throw new Error(
        `${urlName} is set without FORGEJO_OAUTH_${n}_CLIENT_ID and FORGEJO_OAUTH_${n}_CLIENT_SECRET.`,
      );
    }
    apps.push({
      key: forgejoKey(host),
      kind: "forgejo",
      label: env[`FORGEJO_OAUTH_${n}_NAME`]?.trim() || host,
      webOrigin,
      apiBase: `${webOrigin}/api/v1`,
      ...creds,
    });
  }
  return {
    apps,
    maxBytes: parsePositiveInt(
      env.FORGE_FILE_MAX_BYTES,
      "FORGE_FILE_MAX_BYTES",
      FORGE_FILE_DEFAULT_MAX_BYTES,
      "It caps the file shown inside a task.",
    ),
  };
}
