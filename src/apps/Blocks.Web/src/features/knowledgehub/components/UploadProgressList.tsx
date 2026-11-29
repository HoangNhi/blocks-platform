import { CheckCircle2, Clock, Loader2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import type { UploadQueueItem } from "../types/documents.types";
import { formatBytes } from "./document-format";

const CANCELLABLE: UploadQueueItem["status"][] = [
  "queued",
  "creating-intent",
  "uploading",
];

export function UploadProgressList({
  items,
  onCancel,
  onClearFinished,
}: {
  items: UploadQueueItem[];
  onCancel?: (key: string) => void;
  onClearFinished?: () => void;
}) {
  if (!items.length) return null;

  const hasFinished = items.some(
    (item) => item.status === "registered" || item.status === "failed",
  );

  return (
    <Card className="gap-3 py-4 shadow-none">
      <CardHeader className="flex flex-row items-center justify-between gap-3 pb-0">
        <CardTitle className="text-base">Tiến trình tải tài liệu</CardTitle>
        {hasFinished && onClearFinished && (
          <Button variant="ghost" size="sm" onClick={onClearFinished}>
            Dọn danh sách
          </Button>
        )}
      </CardHeader>
      <CardContent className="grid max-h-80 gap-4 overflow-y-auto">
        {items.map((item) => {
          const percent = item.totalBytes
            ? Math.min(
                100,
                Math.round((item.loadedBytes / item.totalBytes) * 100),
              )
            : 0;

          return (
            <div key={item.key} className="grid gap-2">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">
                    {item.file.name}
                  </p>
                  {item.file.size > 0 && (
                    <p className="text-xs text-muted-foreground">
                      {formatBytes(item.file.size)}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {item.status === "queued" && (
                    <Badge variant="outline">
                      <Clock className="mr-1 size-3" /> Đang chờ
                    </Badge>
                  )}
                  {item.status === "registered" && (
                    <Badge variant="secondary">
                      <CheckCircle2 className="mr-1 size-3" /> Đã đăng ký
                    </Badge>
                  )}
                  {item.status === "registering" && (
                    <Badge variant="secondary">
                      <Loader2 className="mr-1 size-3 animate-spin" /> Đang
                      đăng ký
                    </Badge>
                  )}
                  {onCancel && CANCELLABLE.includes(item.status) && (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={"Hủy tải " + item.file.name}
                      onClick={() => onCancel(item.key)}
                    >
                      <X className="size-4" />
                    </Button>
                  )}
                </div>
              </div>

              {item.status === "uploading" && (
                <>
                  <Progress value={percent} />
                  <p className="text-xs text-muted-foreground">
                    {formatBytes(item.loadedBytes)} /{" "}
                    {formatBytes(item.totalBytes)}
                    {" · "}
                    {percent}%
                  </p>
                </>
              )}

              {item.status === "registering" && (
                <p className="text-xs text-muted-foreground">
                  Đã truyền bytes. Đang xác nhận và đăng ký tài liệu.
                </p>
              )}

              {item.error && (
                <p role="alert" className="text-xs text-destructive">
                  {item.error}
                </p>
              )}
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
