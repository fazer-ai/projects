export interface TimezoneGroup {
  region: string;
  zones: string[];
}

// NOTE: The runtime's own IANA list, so the options are exactly the names the server's
// `Intl.DateTimeFormat` check will accept.
// The current value is added when the runtime does not list it (an alias saved by another client,
// or a runtime older than the database), because a <select> whose value has no option silently
// shows the first entry and saving would then overwrite the real one. A name with no region
// (`UTC`) joins `Etc`, IANA's own group for fixed offsets.
export function groupTimezones(current?: string): TimezoneGroup[] {
  const zones = new Set<string>(
    typeof Intl.supportedValuesOf === "function"
      ? Intl.supportedValuesOf("timeZone")
      : [],
  );
  zones.add("UTC");
  if (current) zones.add(current);

  const groups = new Map<string, string[]>();
  for (const zone of zones) {
    const slash = zone.indexOf("/");
    const region = slash === -1 ? "Etc" : zone.slice(0, slash);
    const list = groups.get(region);
    if (list) list.push(zone);
    else groups.set(region, [zone]);
  }
  // NOTE: Code-unit order, not `localeCompare`: IANA names are ASCII, and the order must not
  // depend on the browser's locale data.
  return [...groups.keys()]
    .sort()
    .map((region) => ({ region, zones: (groups.get(region) ?? []).sort() }));
}

// NOTE: "America/Argentina/Buenos_Aires" reads as "Argentina/Buenos Aires" under its region.
export function timezonePlace(zone: string): string {
  const slash = zone.indexOf("/");
  return (slash === -1 ? zone : zone.slice(slash + 1)).replaceAll("_", " ");
}

// NOTE: "GMT-3" as the runtime prints it for the current instant; empty when the runtime cannot.
export function timezoneOffset(zone: string, now = new Date()): string {
  try {
    const part = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      timeZoneName: "shortOffset",
    })
      .formatToParts(now)
      .find((p) => p.type === "timeZoneName");
    return part?.value ?? "";
  } catch {
    return "";
  }
}
