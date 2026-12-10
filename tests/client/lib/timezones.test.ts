import { describe, expect, test } from "bun:test";
import { groupTimezones } from "@/client/lib/timezones";

describe("groupTimezones", () => {
  test("groups the IANA list by region, with UTC offered", () => {
    const groups = groupTimezones("America/Sao_Paulo");
    const regions = groups.map((g) => g.region);
    expect(regions).toContain("America");
    expect(regions).toContain("Europe");
    const america = groups.find((g) => g.region === "America");
    expect(america?.zones).toContain("America/Sao_Paulo");
    const all = groups.flatMap((g) => g.zones);
    expect(all).toContain("UTC");
    expect(new Set(all).size).toBe(all.length);
  });

  test("keeps the current value selectable even when the runtime does not list it", () => {
    const groups = groupTimezones("Etc/Unlisted_Zone");
    expect(groups.flatMap((g) => g.zones)).toContain("Etc/Unlisted_Zone");
  });

  test("regions and zones are sorted", () => {
    const groups = groupTimezones("UTC");
    const regions = groups.map((g) => g.region);
    expect(regions).toEqual([...regions].sort());
    for (const group of groups) {
      expect(group.zones).toEqual([...group.zones].sort());
    }
  });
});
