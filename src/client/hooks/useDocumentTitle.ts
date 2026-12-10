import { useEffect } from "react";

export const APP_TITLE = "fazer.ai projects";

// NOTE: the tab says which view it is and how many tasks are in it ("Hoje (5)"), so a pinned tab
// can be read without switching to it.
export function useDocumentTitle(title: string) {
  useEffect(() => {
    document.title = `${title} · ${APP_TITLE}`;
    return () => {
      document.title = APP_TITLE;
    };
  }, [title]);
}
