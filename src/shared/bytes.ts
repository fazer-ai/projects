// NOTE: fazer-ai/projects#318. One family for every size the app writes, on the screen and in the
// API's messages: `formatBytes` for one size, `formatByteRange` for two side by side. Both pick the
// unit here and write the number in the reader's language. A size whose whole KB rounds to 1000 is
// written in MB, never as "1000 KB".
// NOTE: fazer-ai/projects#800. In powers of 1000, like the plan quotas (docs/saas.md, section 3) and
// the byte counts an operator writes (`ATTACHMENTS_MAX_BYTES`): a file and the limit it is measured
// against read in the same unit, so the 100 MB default reads "100 MB" next to a file's size.
const KB = 1000;
const MB = 1000 * KB;

function byteUnit(bytes: number): { divisor: number; unit: string } {
  if (bytes < KB) return { divisor: 1, unit: "B" };
  if (Math.round(bytes / KB) < KB) return { divisor: KB, unit: "KB" };
  return { divisor: MB, unit: "MB" };
}

function formatInUnit(
  bytes: number,
  { divisor, unit }: { divisor: number; unit: string },
  decimals: number,
  locale: string,
): string {
  const value = (bytes / divisor).toLocaleString(locale, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return `${value} ${unit}`;
}

export function formatBytes(bytes: number, locale: string): string {
  const unit = byteUnit(bytes);
  const exact = Number.isInteger(bytes / unit.divisor);
  const decimals = unit.unit === "MB" && !exact ? 1 : 0;
  return formatInUnit(bytes, unit, decimals, locale);
}

// NOTE: fazer-ai/projects#694. A size that an operator set as a byte count in the environment
// (`ATTACHMENTS_ORG_MAX_BYTES`), in powers of 1000, so the 1000000 they wrote reads "1 MB" and not
// "977 KB". Whole B and KB; MB and GB with one decimal unless exact. A value whose rounding reaches
// the next unit is written in that unit, never as "1000 KB".
const DECIMAL_UNITS = [
  { divisor: 1, unit: "B", decimals: 0 },
  { divisor: 1e3, unit: "KB", decimals: 0 },
  { divisor: 1e6, unit: "MB", decimals: 1 },
  { divisor: 1e9, unit: "GB", decimals: 1 },
] as const;

export function formatDecimalBytes(bytes: number, locale: string): string {
  let index = 0;
  while (index < DECIMAL_UNITS.length - 1) {
    const here = DECIMAL_UNITS[index] as (typeof DECIMAL_UNITS)[number];
    const shown = Number((bytes / here.divisor).toFixed(here.decimals));
    if (shown < 1000) break;
    index++;
  }
  const { divisor, unit, decimals } = DECIMAL_UNITS[
    index
  ] as (typeof DECIMAL_UNITS)[number];
  const exact = Number.isInteger(bytes / divisor);
  return formatInUnit(bytes, { divisor, unit }, exact ? 0 : decimals, locale);
}

// NOTE: fazer-ai/projects#303. Two sizes said side by side ("the first X of Y"), in the unit of the
// larger one and with the same number of decimals, raised until they read apart: rounded on their
// own they met near the cap ("1024 KB of 1.0 MB", "1 MB of 1.0 MB"). Sizes that two decimals of a MB
// still cannot tell apart are written as byte counts.
const BYTE_RANGE_MAX_DECIMALS = 2;

export function formatByteRange(
  part: number,
  whole: number,
  locale: string,
): { part: string; whole: string } {
  const unit = byteUnit(Math.max(part, whole));
  const asBytes = (value: number) =>
    formatInUnit(value, byteUnit(0), 0, locale);
  if (unit.unit === "B") return { part: asBytes(part), whole: asBytes(whole) };
  const from = unit.unit === "KB" ? 0 : 1;
  for (let decimals = from; decimals <= BYTE_RANGE_MAX_DECIMALS; decimals++) {
    const shown = {
      part: formatInUnit(part, unit, decimals, locale),
      whole: formatInUnit(whole, unit, decimals, locale),
    };
    if (shown.part !== shown.whole || part === whole) return shown;
  }
  return { part: asBytes(part), whole: asBytes(whole) };
}
