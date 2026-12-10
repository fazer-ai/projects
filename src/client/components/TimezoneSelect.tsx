import { type SelectHTMLAttributes, useMemo } from "react";
import { useTranslation } from "react-i18next";
import {
  groupTimezones,
  timezoneOffset,
  timezonePlace,
} from "@/client/lib/timezones";
import { Select } from "./Select";

type TimezoneSelectProps = Omit<
  SelectHTMLAttributes<HTMLSelectElement>,
  "children" | "value" | "onChange"
> & {
  value: string;
  onChange: (timezone: string) => void;
};

// The IANA list grouped by region, each option reading "Sao Paulo (GMT-3)". The option VALUE is the
// IANA name the API stores, so what is submitted is exactly what `Intl` on the server validates.
export function TimezoneSelect({
  value,
  onChange,
  ...props
}: TimezoneSelectProps) {
  const { t } = useTranslation();
  const groups = useMemo(() => {
    const now = new Date();
    return groupTimezones(value).map((group) => ({
      region: group.region,
      options: group.zones.map((zone) => {
        const offset = timezoneOffset(zone, now);
        const place = timezonePlace(zone);
        return { zone, label: offset ? `${place} (${offset})` : place };
      }),
    }));
  }, [value]);

  const regionLabel = (region: string) => {
    switch (region) {
      case "Africa":
        return t("timezones.africa", "Africa");
      case "America":
        return t("timezones.america", "Americas");
      case "Antarctica":
        return t("timezones.antarctica", "Antarctica");
      case "Arctic":
        return t("timezones.arctic", "Arctic");
      case "Asia":
        return t("timezones.asia", "Asia");
      case "Atlantic":
        return t("timezones.atlantic", "Atlantic");
      case "Australia":
        return t("timezones.australia", "Australia");
      case "Europe":
        return t("timezones.europe", "Europe");
      case "Indian":
        return t("timezones.indian", "Indian Ocean");
      case "Pacific":
        return t("timezones.pacific", "Pacific");
      case "Etc":
        return t("timezones.utc", "UTC and fixed offsets");
      default:
        return region;
    }
  };

  return (
    <Select value={value} onChange={(e) => onChange(e.target.value)} {...props}>
      {groups.map((group) => (
        <optgroup key={group.region} label={regionLabel(group.region)}>
          {group.options.map((option) => (
            <option key={option.zone} value={option.zone}>
              {option.label}
            </option>
          ))}
        </optgroup>
      ))}
    </Select>
  );
}
