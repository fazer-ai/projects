import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { isDefaultPersonalTitle } from "@/shared/personal-project";

// NOTE: a project's title as the reader sees it. The personal project is stored with a default
// title (`PERSONAL_PROJECT_TITLE`) and shown in the reader's language until its owner renames it
// (fazer-ai/projects#84). A task carries its project's `kind`, so this works anywhere a task is
// shown, the tree or no tree around it (the task panel, the link search).
export function useProjectTitle(): (project: {
  title: string;
  kind: string;
}) => string {
  const { t } = useTranslation();
  return useCallback(
    (project) =>
      isDefaultPersonalTitle(project)
        ? t("projects.personal", "Personal")
        : project.title,
    [t],
  );
}
