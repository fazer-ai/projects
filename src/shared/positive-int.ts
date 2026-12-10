// NOTE: A whole number above zero from an environment variable, or the fallback when it is unset;
// anything else fails by name, saying what an invalid value would break. Shared by `src/config.ts`
// and the attachments settings, which a CLI parses without the app's config.
export function parsePositiveInt(
  raw: string | undefined,
  name: string,
  fallback: number,
  consequence: string,
) {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(
      `${name} must be a positive whole number, got "${raw}". ${consequence}`,
    );
  }
  return value;
}
