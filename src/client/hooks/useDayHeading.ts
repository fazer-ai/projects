import { useTranslation } from "react-i18next";
import { addDays, shortDate, weekdayName } from "@/client/lib/taskDates";

// NOTE: "Amanhã · quinta-feira, 24/set": the weekday is what a person plans a week by, the date is
// what they check it against.
export function useDayHeading(): (date: string, today: string) => string {
  const { t, i18n } = useTranslation();
  return (date, today) => {
    const locale = i18n.language;
    const weekday = weekdayName(date, locale);
    const label = `${weekday.charAt(0).toLocaleUpperCase(locale)}${weekday.slice(1)}, ${shortDate(date, locale, today)}`;
    return date === addDays(today, 1)
      ? `${t("views.upcoming.tomorrow", "Tomorrow")} · ${label}`
      : label;
  };
}
