import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");

type Service = { ports?: (string | { host_ip?: string })[] };
const compose = Bun.YAML.parse(
  await Bun.file(join(ROOT, "docker-compose.yml")).text(),
) as { services: Record<string, Service> };

// NOTE: fazer-ai/projects#1250, ported from the template (fullstack-master#756). The development compose runs Postgres with fixed `postgres:postgres` credentials and an
// open Mailpit, and a port published without a host address is bound on every interface (0.0.0.0 and
// ::), so anyone on the developer's network reached them. The app and the suites connect to localhost.
describe("docker-compose.yml", () => {
  const published = Object.entries(compose.services).flatMap(
    ([name, service]) => (service.ports ?? []).map((port) => ({ name, port })),
  );

  test("publishes some port, so the check below has something to read", () => {
    expect(published.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["postgres", "mailpit"]),
    );
  });

  test("binds every published port to 127.0.0.1", () => {
    const open = published.filter(({ port }) =>
      typeof port === "string"
        ? !port.startsWith("127.0.0.1:")
        : port.host_ip !== "127.0.0.1",
    );
    expect(open).toEqual([]);
  });
});
