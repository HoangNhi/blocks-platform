import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useKnowledgeHubSession } from "./KnowledgeHubCacheBoundary";
import { useEffect, useRef } from "react";
import { documentsApi } from "../api/documents.api";
import { invalidateDocumentScope } from "./document-query-keys";
import { toast } from "sonner";

type DeleteArgs = {
  id: string;
  guard: ReturnType<typeof useKnowledgeHubSession>["current"];
};

export function useDocumentMutations(
  actorId: string | null,
  collectionId: string | null,
) {
  const client = useQueryClient();
  const session = useKnowledgeHubSession();
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const isCurrent = (guard: typeof session.current) =>
    mounted.current && guard === session.current;

  const capture = () => {
    const guard = session.current;
    if (!actorId || !collectionId || guard.actorId !== actorId) {
      throw new Error("Tài khoản đã thay đổi; vui lòng thử lại.");
    }
    return guard;
  };

  const remove = useMutation({
    mutationFn: (args: DeleteArgs) => documentsApi.remove(args.id),
    retry: false,
    onSuccess: (result, args) => {
      if (!isCurrent(args.guard) || !args.guard.actorId) return;

      if (collectionId) {
        invalidateDocumentScope(client, args.guard.actorId, collectionId);
      }

      if (result.CleanupStatus === "COMPLETED") {
        toast.success("Tài liệu đã được xóa thành công.");
      } else {
        toast.warning(
          "Tài liệu đã được xóa; tệp gốc chưa được dọn và vẫn được giữ lại.",
        );
      }
    },
  });

  const deleteDocument = async (id: string) => {
    const guard = capture();
    const result = await remove.mutateAsync({ id, guard });
    return isCurrent(guard) ? result : null;
  };

  const downloadDocument = async (id: string, fileName: string) => {
    let guard: typeof session.current;
    try {
      guard = capture();
    } catch (error) {
      toast.error(errorText(error, "Không thể tải tài liệu."));
      return;
    }

    try {
      const blob = await documentsApi.download(id);
      if (!isCurrent(guard)) return;

      const objectUrl = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement("a");
        anchor.href = objectUrl;
        anchor.download = fileName;
        anchor.click();
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
    } catch (error) {
      if (isCurrent(guard)) {
        toast.error(errorText(error, "Không thể tải tài liệu."));
      }
    }
  };

  return { remove, deleteDocument, downloadDocument };
}

function errorText(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}
