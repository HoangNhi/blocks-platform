import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import type { DocumentDto } from "../types/documents.types";

export function DocumentDeleteDialog({
  target,
  pending,
  error,
  onOpenChange,
  onConfirm,
}: {
  target: DocumentDto | null;
  pending: boolean;
  error: string | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!pending) onOpenChange(open);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Xóa tài liệu?</DialogTitle>
          <DialogDescription>
            Tài liệu sẽ bị xóa khỏi danh sách tài liệu. Việc dọn tệp gốc có thể hoàn tất
            sau.
          </DialogDescription>
        </DialogHeader>
        {target && (
          <p className="break-words text-sm font-medium">
            {target.OriginalFileName}
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button
            variant="outline"
            disabled={pending}
            onClick={() => onOpenChange(false)}
          >
            Hủy
          </Button>
          <Button disabled={pending} onClick={onConfirm}>
            {pending ? "Đang xóa..." : "Xóa tài liệu"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
