import { describe, expect, test } from "bun:test";
import { formatExport, parseExportArgs } from "@/shared/access-records-export";

describe("the export's arguments", () => {
  test("bare dates cover whole UTC days, an id is an id and an address is lowercased", () => {
    const byId = parseExportArgs([
      "--user",
      "12",
      "--from",
      "2026-05-01",
      "--to",
      "2026-05-31",
    ]);
    expect(byId.user).toEqual({ id: 12n });
    expect(byId.from.toISOString()).toBe("2026-05-01T00:00:00.000Z");
    expect(byId.to.toISOString()).toBe("2026-05-31T23:59:59.999Z");
    expect(byId.format).toBe("csv");
    expect(byId.withAgents).toBe(false);
    const byEmail = parseExportArgs([
      "--user",
      " Ana@Example.com",
      "--from",
      "2026-05-01T12:00:00Z",
      "--to",
      "2026-05-01T13:00:00Z",
      "--format",
      "json",
      "--with-agents",
    ]);
    expect(byEmail.user).toEqual({ email: "ana@example.com" });
    expect(byEmail.to.toISOString()).toBe("2026-05-01T13:00:00.000Z");
    expect(byEmail.format).toBe("json");
    expect(byEmail.withAgents).toBe(true);
  });

  test("a missing flag, an unknown one, a bad date or a reversed period is refused", () => {
    expect(() => parseExportArgs([])).toThrow("Usage:");
    expect(() =>
      parseExportArgs(["--user", "1", "--from", "2026-05-01"]),
    ).toThrow("Usage:");
    expect(() =>
      parseExportArgs(["--user", "1", "--from", "x", "--to", "2026-05-01"]),
    ).toThrow("data inválida");
    expect(() =>
      parseExportArgs([
        "--user",
        "1",
        "--from",
        "2026-02-01",
        "--to",
        "2026-02-31",
      ]),
    ).toThrow("data inválida");
    expect(() =>
      parseExportArgs([
        "--user",
        "1",
        "--from",
        "2026-02-30T10:00:00Z",
        "--to",
        "2026-03-01",
      ]),
    ).toThrow("data inválida");
    expect(() =>
      parseExportArgs([
        "--user",
        "1",
        "--from",
        "2026-05-01T10:00:00",
        "--to",
        "2026-05-02",
      ]),
    ).toThrow("data inválida");
    expect(
      parseExportArgs([
        "--user",
        "1",
        "--from",
        "2026-05-01T10:00:00-03:00",
        "--to",
        "2026-05-02",
      ]).from.toISOString(),
    ).toBe("2026-05-01T13:00:00.000Z");
    expect(() =>
      parseExportArgs([
        "--user",
        "1",
        "--from",
        "2026-06-01",
        "--to",
        "2026-05-01",
      ]),
    ).toThrow("depois");
    expect(() =>
      parseExportArgs([
        "--user",
        "1",
        "--from",
        "2026-05-01",
        "--to",
        "2026-05-02",
        "--format",
        "xml",
      ]),
    ).toThrow("formato");
    expect(() => parseExportArgs(["--usr", "1"])).toThrow("desconhecida");
  });
});

test("the export writes every stored field, an empty one as empty, in CSV and JSON", () => {
  const rows = [
    {
      userId: 3n,
      principal: "HUMAN",
      orgId: null,
      ip: "203.0.113.1",
      port: 51000,
      channel: "web",
      occurredAt: new Date("2026-05-01T10:00:00Z"),
    },
    {
      userId: 4n,
      principal: "AGENT",
      orgId: 1n,
      ip: "2001:db8::1",
      port: null,
      channel: "mcp",
      occurredAt: new Date("2026-05-01T11:00:00Z"),
    },
  ];
  expect(formatExport(rows, "csv")).toBe(
    "user_id,principal,org_id,ip,port,channel,occurred_at\n" +
      "3,HUMAN,,203.0.113.1,51000,web,2026-05-01T10:00:00.000Z\n" +
      "4,AGENT,1,2001:db8::1,,mcp,2026-05-01T11:00:00.000Z\n",
  );
  expect(JSON.parse(formatExport(rows, "json"))).toEqual([
    {
      user_id: "3",
      principal: "HUMAN",
      org_id: null,
      ip: "203.0.113.1",
      port: 51000,
      channel: "web",
      occurred_at: "2026-05-01T10:00:00.000Z",
    },
    {
      user_id: "4",
      principal: "AGENT",
      org_id: "1",
      ip: "2001:db8::1",
      port: null,
      channel: "mcp",
      occurred_at: "2026-05-01T11:00:00.000Z",
    },
  ]);
});
