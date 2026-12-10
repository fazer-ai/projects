import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

// NOTE: fazer-ai/projects#1021. `deploy/` is what the self-hosted guide and its runbook for agents
// download: a compose that needs a variable `.env.example` does not list stops the install at its first
// `docker compose up`, with an error the person did not cause, and an image without a version tag runs
// whatever the registry moved it to.
const DEPLOY = resolve(import.meta.dir, "../../deploy");

type Service = { image?: string; environment?: Record<string, string> };
type Compose = { services: Record<string, Service> };

const read = (name: string) => Bun.file(join(DEPLOY, name)).text();
const compose = async (name: string) =>
  Bun.YAML.parse(await read(name)) as Compose;

// NOTE: `${NAME:?...}` anywhere in the file, nested defaults included (`${PUBLIC_URL:-https://${DOMAIN:?...}}`).
const requiredVariables = (text: string) =>
  new Set(
    [...text.matchAll(/\$\{([A-Z0-9_]+):\?/g)].flatMap((m) =>
      m[1] ? [m[1]] : [],
    ),
  );

// NOTE: the lines a person fills, not the commented examples.
const listedVariables = (text: string) =>
  new Set(
    text
      .split("\n")
      .map((line) => line.match(/^([A-Z0-9_]+)=/)?.[1])
      .filter((name): name is string => Boolean(name)),
  );

// NOTE: every `${NAME` the compose reads, with a default or not (the verifier's s13 on #1021).
const readVariables = (text: string) =>
  new Set(
    [...text.matchAll(/\$\{([A-Z0-9_]+)/g)].flatMap((m) =>
      m[1] ? [m[1]] : [],
    ),
  );

// NOTE: a variable named on a line of its own, set or commented out (`# NAME=`).
const mentionedVariables = (text: string) =>
  new Set(
    text
      .split("\n")
      .map((line) => line.match(/^(?:# )?([A-Z0-9_]+)=/)?.[1])
      .filter((name): name is string => Boolean(name)),
  );

describe("deploy/", () => {
  test("every variable a compose file reads, defaulted ones included, has an entry in .env.example", async () => {
    const mentioned = mentionedVariables(await read(".env.example"));
    for (const file of ["compose.yaml", "compose.caddy.yaml"]) {
      for (const name of readVariables(await read(file))) {
        expect(`${file}: ${name} ${mentioned.has(name)}`).toBe(
          `${file}: ${name} true`,
        );
      }
    }
  });

  test("every variable a compose file requires is a line of .env.example", async () => {
    const listed = listedVariables(await read(".env.example"));
    for (const file of ["compose.yaml", "compose.caddy.yaml"]) {
      const required = requiredVariables(await read(file));
      expect(required.size).toBeGreaterThan(0);
      for (const name of required) {
        expect(`${file}: ${name} ${listed.has(name)}`).toBe(
          `${file}: ${name} true`,
        );
      }
    }
  });

  test("every image is pinned to a version, and the app's tag comes only from PROJECTS_VERSION", async () => {
    const base = (await compose("compose.yaml")).services;
    const caddy = (await compose("compose.caddy.yaml")).services;
    const images = new Map<string, string>();
    for (const services of [base, caddy]) {
      for (const [name, service] of Object.entries(services)) {
        if (service.image) images.set(name, service.image);
      }
    }
    expect([...images.keys()].sort()).toEqual(["app", "caddy", "postgres"]);
    expect(images.get("app")).toMatch(
      /^\$\{PROJECTS_IMAGE:\?[^}]*\}:\$\{PROJECTS_VERSION:\?[^}]*\}$/,
    );
    for (const name of ["caddy", "postgres"]) {
      const image = images.get(name) ?? "";
      const tag = image.includes(":") ? image.split(":").pop() : "";
      expect(`${name}: ${tag}`).toMatch(new RegExp(`^${name}: \\d[\\w.-]*$`));
    }
    const example = await read(".env.example");
    expect(example).toMatch(/^PROJECTS_VERSION=$/m);
    // No default edition: a Pro install that forgets the image must stop, not come up as the Free.
    expect(example).toMatch(/^PROJECTS_IMAGE=$/m);
  });

  test("the app reads its secrets and database from .env, and Caddy proxies to the app's port", async () => {
    const app = (await compose("compose.yaml")).services.app;
    expect(app?.environment?.NODE_ENV).toBe("production");
    expect(app?.environment?.PORT).toBe("3000");
    expect(app?.environment?.DATABASE_URL).toContain("@postgres:5432/projects");
    const caddyfile = await read("Caddyfile");
    expect(caddyfile).toMatch(/^\{\$DOMAIN\} \{$/m);
    expect(caddyfile).toMatch(/reverse_proxy app:3000/);
  });
});
