import { useState } from "react";
import { Search, ChevronLeft, ChevronRight, FolderOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useDocuments } from "../hooks/useDocuments";
import { useDocumentMutations } from "../hooks/useDocumentMutations";
import { useDebouncedValue } from "../hooks/useDebouncedValue";
import type { RetryOutcome } from "../hooks/useDocumentUploads";
import { DocumentDeleteDialog } from "./DocumentDeleteDialog";
import { DocumentRow } from "./DocumentRow";
import type {
  DocumentDto,
  DocumentListStatusFilter,
} from "../types/documents.types";
import {
  DOCUMENT_STATUS_FILTERS,
  DOCUMENT_STATUS_LABELS,
} from "./document-format";

export function DocumentRepository({
  actorId,
  collectionId,
  canAdd,
  canView,
  canDelete,
  retryDisabled,
  onRetry,
  onReselect,
}: {
  actorId: string | null;
  collectionId: string | null;
  canAdd: boolean;
  canView: boolean;
  canDelete: boolean;
  retryDisabled: boolean;
  onRetry: (documentId: string, name: string) => Promise<RetryOutcome>;
  onReselect: (documentId: string, file: File) => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  // Wait for typing to pause before asking the server.
  const debouncedQuery = useDebouncedValue(query.trim(), 300);
  const [needsFile, setNeedsFile] = useState<ReadonlySet<string>>(new Set());
  const [status, setStatus] = useState<DocumentListStatusFilter | "ALL">(
    "ALL",
  );
  const [pageIndex, setPageIndex] = useState(1);
  const [deleteTarget, setDeleteTarget] = useState<DocumentDto | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const params = {
    q: debouncedQuery || undefined,
    registration_status: status === "ALL" ? undefined : status,
    page_index: pageIndex,
    page_size: 20,
  };

  const list = useDocuments(actorId, collectionId, canView, params);
  const mutations = useDocumentMutations(actorId, collectionId);

  const retry = async (document: DocumentDto) => {
    const outcome = await onRetry(document.Id, document.OriginalFileName);
    if (outcome !== "needs-file") return;
    setNeedsFile((current) => new Set(current).add(document.Id));
  };

  const reselect = async (document: DocumentDto, file: File) => {
    await onReselect(document.Id, file);
    setNeedsFile((current) => {
      const next = new Set(current);
      next.delete(document.Id);
      return next;
    });
  };

  const openDelete = (document: DocumentDto) => {
    mutations.remove.reset();
    setDeleteError(null);
    setDeleteTarget(document);
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleteError(null);
    try {
      await mutations.deleteDocument(deleteTarget.Id);
      setDeleteTarget(null);
    } catch (error) {
      // Keep the dialog open and show why the delete did not happen.
      setDeleteError(
        error instanceof Error ? error.message : "Không thể xóa tài liệu.",
      );
    }
  };

  return (
    <Card className="gap-3 py-4 shadow-none">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <FolderOpen className="size-4" />
          Tài liệu trong bộ sưu tập
        </CardTitle>
      </CardHeader>
      <CardContent className="grid min-w-0 gap-4">
        <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
          <div className="relative min-w-0 flex-1">
            <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              className="pl-9"
              value={query}
              placeholder="Tìm theo tên tài liệu..."
              aria-label="Tìm tài liệu theo tên"
              onChange={(event) => {
                setQuery(event.target.value);
                setPageIndex(1);
              }}
            />
          </div>
          <Select
            value={status}
            onValueChange={(value) => {
              setStatus(value as DocumentListStatusFilter | "ALL");
              setPageIndex(1);
            }}
          >
            <SelectTrigger
              className="w-full sm:w-52"
              aria-label="Lọc trạng thái"
            >
              <SelectValue placeholder="Tất cả trạng thái" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ALL">Tất cả trạng thái</SelectItem>
              {DOCUMENT_STATUS_FILTERS.map((value) => (
                <SelectItem key={value} value={value}>
                  {DOCUMENT_STATUS_LABELS[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {list.isLoading && (
          <div className="grid gap-2">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        )}

        {list.isError && (
          <div role="alert" className="grid gap-2 text-sm">
            <p>Không thể tải danh sách tài liệu.</p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void list.refetch()}
            >
              Thử lại
            </Button>
          </div>
        )}

        {list.isSuccess && list.data.Data.length === 0 && (
          <div className="py-8 text-center text-sm text-muted-foreground">
            Chưa có tài liệu phù hợp trong bộ sưu tập này.
          </div>
        )}

        {list.isSuccess && list.data.Data.length > 0 && (
          <>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Tài liệu</TableHead>
                  <TableHead className="hidden sm:table-cell">Loại</TableHead>
                  <TableHead className="hidden sm:table-cell">Dung lượng</TableHead>
                  <TableHead className="hidden md:table-cell">
                    Ngày tải lên
                  </TableHead>
                  <TableHead>Trạng thái</TableHead>
                  <TableHead className="text-right">Thao tác</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.data.Data.map((item) => (
                  <DocumentRow
                    key={item.Id}
                    document={item}
                    canAdd={canAdd}
                    canDelete={canDelete}
                    needsFile={needsFile.has(item.Id)}
                    retryDisabled={retryDisabled}
                    onDownload={(doc) =>
                      void mutations.downloadDocument(
                        doc.Id,
                        doc.OriginalFileName,
                      )
                    }
                    onDelete={openDelete}
                    onRetry={(doc) => void retry(doc)}
                    onReselect={(doc, file) => void reselect(doc, file)}
                  />
                ))}
              </TableBody>
            </Table>
            <div className="flex items-center justify-between gap-3">
              <p className="text-xs text-muted-foreground">
                Trang {list.data.PageIndex} · {list.data.TotalRow} tài liệu
              </p>
              <div className="flex gap-1">
                <Button
                  size="icon"
                  variant="outline"
                  aria-label="Trang trước"
                  disabled={pageIndex <= 1 || list.isFetching}
                  onClick={() =>
                    setPageIndex((value) => Math.max(1, value - 1))
                  }
                >
                  <ChevronLeft className="size-4" />
                </Button>
                <Button
                  size="icon"
                  variant="outline"
                  aria-label="Trang sau"
                  disabled={
                    pageIndex >=
                      Math.max(
                        1,
                        Math.ceil(list.data.TotalRow / list.data.PageSize),
                      ) || list.isFetching
                  }
                  onClick={() => setPageIndex((value) => value + 1)}
                >
                  <ChevronRight className="size-4" />
                </Button>
              </div>
            </div>
          </>
        )}
      </CardContent>

      <DocumentDeleteDialog
        target={deleteTarget}
        pending={mutations.remove.isPending}
        error={deleteError}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        onConfirm={() => void confirmDelete()}
      />
    </Card>
  );
}
