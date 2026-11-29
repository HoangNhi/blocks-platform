import type { QueryClient } from "@tanstack/react-query";
import type { DocumentListParams } from "../types/documents.types";
import { collectionKeys } from "./collection-query-keys";

export const documentKeys = {
  all: ["knowledgehub-documents"] as const,
  actor: (actorId: string) => ["knowledgehub-documents", actorId] as const,
  collection: (actorId: string, collectionId: string) =>
    [...documentKeys.actor(actorId), collectionId] as const,
  list: (actorId: string, collectionId: string, params: DocumentListParams) =>
    [
      ...documentKeys.collection(actorId, collectionId),
      "list",
      params,
    ] as const,
};

/**
 * Refresh everything a document create/delete changes for one actor:
 * the collection's document list, its detail and the DocumentCount in lists.
 */
export function invalidateDocumentScope(
  client: QueryClient,
  actorId: string,
  collectionId: string,
) {
  void client.invalidateQueries({
    queryKey: documentKeys.collection(actorId, collectionId),
  });
  void client.invalidateQueries({
    queryKey: collectionKeys.detail(actorId, collectionId),
  });
  void client.invalidateQueries({ queryKey: collectionKeys.lists(actorId) });
}
