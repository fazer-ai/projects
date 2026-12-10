// NOTE: ported from bunfire (fazer-ai/bunfire#542), which took it from agents-master. Only the numeric base of a tag is
// compared ("v1.2.3-rc.1" reads as 1.2.3), and anything that does not parse makes the answer "no
// update": a wrong "new version" notice is worse than a missing one.
function parse(version: string): [number, number, number] | null {
  const base = version.trim().replace(/^v/i, "").split(/[-+]/, 1)[0] ?? "";
  if (!base) return null;
  const parts = base.split(".");
  if (parts.length > 3) return null;
  const nums: number[] = [];
  for (const part of parts) {
    // NOTE: Number("") is 0, so an empty segment ("1..2") would otherwise read as a version.
    if (!/^\d+$/.test(part)) return null;
    nums.push(Number(part));
  }
  return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0];
}

export function isVersion(value: string): boolean {
  return parse(value) !== null;
}

// NOTE: true only when `latest` is strictly newer than `current`. There is no exception for the
// "0.0.0" the repository carries: a server running 0.0.0 with a source (a self-hosted edition's
// default since fazer-ai/projects#951, or one someone set) is behind every release, so it says so.
export function isUpdateAvailable(
  current: string,
  latest: string | null,
): boolean {
  if (!latest) return false;
  const a = parse(latest);
  const b = parse(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return false;
}
