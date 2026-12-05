import { useRef } from "react";
import type { DocumentDto } from "../types/documents.types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Download, FileUp, RefreshCw, Trash2 } from "lucide-react";
import {
  DOCUMENT_ACCEPT,
  DOCUMENT_STATUS_LABELS,
  formatBytes,
  formatDateTime,
  getProcessingLabel,
} from "./document-format";

export function DocumentRow({
  document,
  canAdd,
  canDelete,
  needsFile,
  retryDisabled,
  onDownload,
  onDelete,
  onRetry,
  onReselect,
}: {
  document: DocumentDto;
  canAdd: boolean;
  canDelete: boolean;
  /** Finalize-first retry found no staged bytes: the user must pick the file again. */
  needsFile: boolean;
  retryDisabled: boolean;
  onDownload: (document: DocumentDto) => void;
  onDelete: (document: DocumentDto) => void;
  onRetry: (document: DocumentDto) => void;
  onReselect: (document: DocumentDto, file: File) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const registered = document.RegistrationStatus === "REGISTERED";
  const retryable =
    document.RegistrationStatus === "AWAITING_UPLOAD" ||
    document.RegistrationStatus === "REGISTRATION_FAILED";

  const statusLabel = DOCUMENT_STATUS_LABELS[document.RegistrationStatus];
  const uploadedAt = formatDateTime(document.CreatedAt);
  const registeredAt = formatDateTime(document.RegisteredAt);
  const processingLabel = getProcessingLabel(document.Processing);

  return (
    <tr>
      <td className="w-full max-w-0 p-2">
        <p className="truncate font-medium">{document.Title}</p>
        <p className="truncate text-xs text-muted-foreground">
          {document.OriginalFileName}
          <span className="sm:hidden">
            {" · " + formatBytes(document.SizeBytes)}
          </span>
        </p>
        {retryable && canAdd && needsFile && (
          <p className="text-xs text-destructive">
            Chưa có tệp đã tải lên cho phiên này. Hãy chọn lại tệp gốc.
          </p>
        )}
      </td>
      <td className="hidden p-2 uppercase sm:table-cell">
        {document.FileExtension.replace(".", "")}
      </td>
      <td className="hidden p-2 sm:table-cell">
        {formatBytes(document.SizeBytes)}
      </td>
      <td className="hidden whitespace-nowrap p-2 text-xs text-muted-foreground md:table-cell">
        <time
          dateTime={document.CreatedAt}
          title={registeredAt ? "Đăng ký lúc " + registeredAt : undefined}
        >
          {uploadedAt}
        </time>
      </td>
      <td className="p-2">
        <Badge variant={registered ? "secondary" : "outline"}>
          {statusLabel}
        </Badge>
        {processingLabel && (
          <p className="mt-1 text-xs text-muted-foreground">
            {processingLabel}
          </p>
        )}
      </td>
      <td className="p-2 text-right">
        <div className="flex justify-end gap-1">
          {retryable && canAdd && (
            <>
              <input
                ref={inputRef}
                type="file"
                accept={DOCUMENT_ACCEPT}
                className="sr-only"
                tabIndex={-1}
                aria-label={"Chọn lại tệp " + document.Title}
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  if (file) onReselect(document, file);
                  event.currentTarget.value = "";
                }}
              />
              {needsFile ? (
                <Button
                  size="icon"
                  variant="ghost"
                  disabled={retryDisabled}
                  aria-label={"Chọn lại tệp gốc cho " + document.Title}
                  onClick={() => inputRef.current?.click()}
                >
                  <FileUp className="size-4" />
                </Button>
              ) : (
                <Button
                  size="icon"
                  variant="ghost"
                  disabled={retryDisabled}
                  aria-label={"Thử lại " + document.Title}
                  onClick={() => onRetry(document)}
                >
                  <RefreshCw className="size-4" />
                </Button>
              )}
            </>
          )}
          {registered && (
            <Button
              size="icon"
              variant="ghost"
              aria-label={"Tải xuống " + document.Title}
              onClick={() => onDownload(document)}
            >
              <Download className="size-4" />
            </Button>
          )}
          {registered && canDelete && (
            <Button
              size="icon"
              variant="ghost"
              aria-label={"Xóa " + document.Title}
              onClick={() => onDelete(document)}
            >
              <Trash2 className="size-4" />
            </Button>
          )}
        </div>
      </td>
    </tr>
  );
}
