import type {
  DocumentListStatusFilter,
  DocumentProcessing,
  DocumentRegistrationStatus,
  ProcessingState,
} from "../types/documents.types";

export const DOCUMENT_ACCEPT = ".pdf,.md,.txt";
export const DOCUMENT_EXTENSIONS = [".pdf", ".md", ".txt"] as const;
/** 50 MiB, matching the FileService and KnowledgeHub limits. */
export const DOCUMENT_MAX_BYTES = 52_428_800;

export const DOCUMENT_STATUS_LABELS: Record<
  DocumentRegistrationStatus,
  string
> = {
  AWAITING_UPLOAD: "Chờ tải lên",
  REGISTERING: "Đang đăng ký",
  REGISTRATION_FAILED: "Đăng ký thất bại",
  REGISTERED: "Đã lưu",
  BLOCKED_PARENT_DELETED: "Bộ sưu tập đã bị xóa",
  PARENT_DELETED_RETAINED: "Bộ sưu tập đã bị xóa",
};

export const DOCUMENT_STATUS_FILTERS: DocumentListStatusFilter[] = [
  "AWAITING_UPLOAD",
  "REGISTERING",
  "REGISTRATION_FAILED",
  "REGISTERED",
];

export function validateDocumentFile(file: File): string | null {
  const dot = file.name.lastIndexOf(".");
  const extension = dot >= 0 ? file.name.slice(dot).toLowerCase() : "";
  if (!(DOCUMENT_EXTENSIONS as readonly string[]).includes(extension)) {
    return "Chỉ chấp nhận PDF, Markdown và TXT.";
  }
  if (file.size <= 0 || file.size > DOCUMENT_MAX_BYTES) {
    return "Tệp phải lớn hơn 0 và không vượt quá 50 MiB.";
  }
  return null;
}

export function formatBytes(value: number) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
}

const dateFormat = new Intl.DateTimeFormat("vi-VN", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
});
const timeFormat = new Intl.DateTimeFormat("vi-VN", {
  hour: "2-digit",
  minute: "2-digit",
});

/** "29/11/2026 11:19" in the viewer's local time zone. */
export function formatDateTime(value: string | null | undefined) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return dateFormat.format(date) + " " + timeFormat.format(date);
}

const PROCESSING_STATE_LABELS: Record<ProcessingState, string> = {
  QUEUED: "Đang chờ xử lý",
  RUNNING: "Đang xử lý · Kiểm tra tệp gốc", // P04 has one stage only: VERIFY_SOURCE
  SUCCEEDED: "Đã kiểm tra tệp gốc",
  FAILED: "Xử lý thất bại",
  CANCELLED: "Đã hủy xử lý",
};

export function getProcessingLabel(
  processing: DocumentProcessing | null | undefined,
): string | null {
  if (!processing) return null;
  return PROCESSING_STATE_LABELS[processing.State] || null;
}
