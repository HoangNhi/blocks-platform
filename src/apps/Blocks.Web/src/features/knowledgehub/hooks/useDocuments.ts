import { useQuery } from "@tanstack/react-query";
import type { DocumentListParams } from "../types/documents.types";
import { documentKeys } from "./document-query-keys";
import { documentsApi } from "../api/documents.api";

export function useDocuments(
  actorId: string | null,
  collectionId: string | null,
  canView: boolean,
  params: DocumentListParams,
) {
  return useQuery({
    queryKey: documentKeys.list(
      actorId ?? "signed-out",
      collectionId ?? "no-collection",
      params,
    ),
    enabled: Boolean(actorId && collectionId && canView),
    queryFn: ({ signal }) => {
      if (!collectionId) throw new Error("Chưa chọn bộ sưu tập");
      return documentsApi.list(collectionId, params, signal);
    },
    retry: false,
  });
}
