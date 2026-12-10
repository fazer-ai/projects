import {
  FileArchive,
  FileChartPie,
  FileCode,
  File as FileIcon,
  FileImage,
  FileMusic,
  FilePlay,
  FileSpreadsheet,
  FileText,
  FileType,
  type LucideIcon,
} from "lucide-react";
import type { AttachmentFileKind } from "@/client/lib/attachmentUrl";

// NOTE: One icon per kind of file, for the markdown chip and the attachment rows (fazer-ai/projects#210,
// #268). The extension badge next to it tells a PDF from a DOCX, so two kinds may share a glyph.
export const FILE_KIND_ICONS: Record<AttachmentFileKind, LucideIcon> = {
  pdf: FileText,
  image: FileImage,
  archive: FileArchive,
  spreadsheet: FileSpreadsheet,
  document: FileText,
  presentation: FileChartPie,
  audio: FileMusic,
  video: FilePlay,
  code: FileCode,
  text: FileType,
  other: FileIcon,
};
