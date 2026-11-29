import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { CloudUpload, FileText } from "lucide-react";
import { useRef, useState } from "react";
import { DOCUMENT_ACCEPT } from "./document-format";

export function DocumentUploader({
  disabled,
  onFilesSelected,
}: {
  disabled: boolean;
  onFilesSelected: (files: File[]) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  return (
    <Card className="border-dashed bg-muted/40 py-0 shadow-none">
      <CardContent
        className={
          "flex flex-col items-center gap-3 p-7 text-center " +
          (dragging ? "ring-2 ring-primary" : "")
        }
        onDragOver={(event) => {
          event.preventDefault();
          if (!disabled) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          if (!disabled && event.dataTransfer.files.length) {
            onFilesSelected(Array.from(event.dataTransfer.files));
          }
        }}
      >
        <div className="rounded-xl bg-background p-3">
          <CloudUpload className="size-7 text-primary" aria-hidden="true" />
        </div>
        <h2 className="text-base font-semibold">Kho tài liệu & Import</h2>
        <p className="max-w-lg text-sm text-muted-foreground">
          Chọn hoặc kéo thả PDF, Markdown, TXT. Mỗi tệp tối đa 50 MiB.
        </p>
        <input
          ref={input}
          type="file"
          accept={DOCUMENT_ACCEPT}
          multiple
          className="sr-only"
          disabled={disabled}
          aria-label="Chọn tài liệu để tải lên"
          onChange={(event) => {
            if (event.currentTarget.files?.length) {
              onFilesSelected(Array.from(event.currentTarget.files));
            }
            event.currentTarget.value = "";
          }}
        />
        <Button disabled={disabled} onClick={() => input.current?.click()}>
          <FileText className="size-4" />
          Chọn tài liệu
        </Button>
      </CardContent>
    </Card>
  );
}
