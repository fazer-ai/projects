import { BUG_REPORT_IMAGE_TYPES } from "@/api/features/bug-reports/bug-reports.limits";

// NOTE: the images a person attaches to a report (BugReportPanel) or to a reply (BugReportConversation,
// #524), read the same way: the server checks type, size and content again, so this is only the early
// answer for what it would refuse.
export const IMAGE_TYPES: readonly string[] = BUG_REPORT_IMAGE_TYPES;

export function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
