import { useCallback, useRef, useState, type RefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
import axios from "axios";
import { toast } from "sonner";
import type { UploadQueueItem } from "../types/documents.types";
import {
  useKnowledgeHubSession,
  type KnowledgeHubSession,
} from "./KnowledgeHubCacheBoundary";
import { DocumentApiError, documentsApi } from "../api/documents.api";
import { invalidateDocumentScope } from "./document-query-keys";
import { validateDocumentFile } from "../components/document-format";

const storageKey = (actorId: string, documentId: string) =>
  "kh-upload:" + actorId + ":" + documentId;

type ScopedItem = UploadQueueItem & { scope: string };

/** Outcome of a finalize-first retry, so the row can ask for the file only when needed. */
export type RetryOutcome =
  | "registered"
  | "needs-file"
  | "gone"
  | "failed"
  | "busy";

const CANCELLED_MESSAGE = "Đã hủy tải lên.";
const FINISHED: UploadQueueItem["status"][] = ["registered", "failed"];

const scopeOf = (actorId: string | null, collectionId: string | null) =>
  (actorId ?? "") + "|" + (collectionId ?? "");

const errorMessage = (error: unknown, fallback: string) =>
  error instanceof Error ? error.message : fallback;

export function useDocumentUploads(
  actorId: string | null,
  collectionId: string | null,
  canAdd: boolean,
) {
  const [items, setItems] = useState<ScopedItem[]>([]);
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const cancelled = useRef(new Set<string>());
  const controllers = useRef(new Map<string, AbortController>());
  const session = useKnowledgeHubSession();
  const queryClient = useQueryClient();
  const scope = scopeOf(actorId, collectionId);

  const patch = useCallback(
    (key: string, change: Partial<UploadQueueItem>) =>
      setItems((all) =>
        all.map((item) => (item.key === key ? { ...item, ...change } : item)),
      ),
    [],
  );

  /** FileService WriteGate is global: only one stage request at a time. */
  const runExclusive = useCallback(async (work: () => Promise<void>) => {
    if (runningRef.current) {
      toast.error("Đang có tệp được tải lên; vui lòng chờ.");
      return false;
    }
    runningRef.current = true;
    setRunning(true);
    try {
      await work();
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
    return true;
  }, []);

  const registered = useCallback(
    (owner: { actorId: string; collectionId: string }, key: string, documentId: string, name: string) => {
      patch(key, { status: "registered", error: null });
      sessionStorage.removeItem(storageKey(owner.actorId, documentId));
      invalidateDocumentScope(queryClient, owner.actorId, owner.collectionId);
      toast.success("Đã tải và đăng ký " + name);
    },
    [patch, queryClient],
  );

  /**
   * Stage then finalize one queue item. Returns false when the actor changed
   * and the caller must stop without touching state for the new actor.
   */
  const transfer = useCallback(
    async (
      guard: KnowledgeHubSession,
      owner: { actorId: string; collectionId: string },
      key: string,
      documentId: string,
      uploadSessionId: string,
      file: File,
    ) => {
      const current = () => isCurrent(session, guard);
      const controller = new AbortController();
      controllers.current.set(key, controller);

      try {
        patch(key, { status: "uploading", loadedBytes: 0, error: null });
        await documentsApi.stage(
          uploadSessionId,
          file,
          (loaded, total) => {
            if (!current()) return;
            patch(key, { loadedBytes: loaded, totalBytes: total || file.size });
          },
          controller.signal,
        );
        controllers.current.delete(key);
        if (!current()) return false;

        // 100% transfer is not registration: wait for finalize.
        patch(key, { status: "registering", loadedBytes: file.size });
        await documentsApi.finalize(documentId);
        if (!current()) return false;

        registered(owner, key, documentId, file.name);
      } catch (error) {
        if (!current()) return false;
        patch(key, {
          status: "failed",
          error: axios.isCancel(error)
            ? CANCELLED_MESSAGE
            : errorMessage(error, "Không thể tải tài liệu."),
        });
      } finally {
        controllers.current.delete(key);
      }
      return true;
    },
    [patch, registered, session],
  );

  const enqueueFiles = useCallback(
    async (files: File[]) => {
      const guard = session.current;
      if (!actorId || !collectionId || !canAdd || guard.actorId !== actorId) {
        toast.error("Bạn không có quyền tải tài liệu lên.");
        return;
      }
      const owner = { actorId, collectionId };

      // Show the whole batch at once so queued files can be cancelled.
      const batch: ScopedItem[] = files.map((file) => {
        const validationError = validateDocumentFile(file);
        return {
          scope: scopeOf(actorId, collectionId),
          key: crypto.randomUUID(),
          file,
          uploadSessionId: crypto.randomUUID(),
          documentId: null,
          status: validationError ? "failed" : "queued",
          loadedBytes: 0,
          totalBytes: file.size,
          error: validationError,
        };
      });
      setItems((all) => [...all, ...batch]);

      await runExclusive(async () => {
        for (const item of batch) {
          if (item.status !== "queued") continue;
          if (!isCurrent(session, guard)) return;
          if (cancelled.current.delete(item.key)) continue;

          patch(item.key, { status: "creating-intent" });
          let documentId: string;
          try {
            const intent = await documentsApi.createUploadIntent(collectionId, {
              UploadSessionId: item.uploadSessionId,
              OriginalFileName: item.file.name,
              DeclaredSizeBytes: item.file.size,
            });
            documentId = intent.DocumentId;
          } catch (error) {
            if (!isCurrent(session, guard)) return;
            patch(item.key, {
              status: "failed",
              error: errorMessage(error, "Không thể tạo phiên tải lên."),
            });
            continue;
          }
          if (!isCurrent(session, guard)) return;

          patch(item.key, { documentId });
          sessionStorage.setItem(
            storageKey(actorId, documentId),
            item.uploadSessionId,
          );

          // A cancel that arrived while the intent was being created.
          if (cancelled.current.delete(item.key)) {
            patch(item.key, { status: "failed", error: CANCELLED_MESSAGE });
            continue;
          }

          const keepGoing = await transfer(
            guard,
            owner,
            item.key,
            documentId,
            item.uploadSessionId,
            item.file,
          );
          if (!keepGoing) return;
        }
      });
    },
    [actorId, collectionId, canAdd, session, runExclusive, transfer, patch],
  );

  /**
   * Retry registration without bytes first. FileService keeps staged bytes, so
   * the user only reselects the file when finalize reports nothing was staged.
   */
  const retry = useCallback(
    async (documentId: string, name: string): Promise<RetryOutcome> => {
      const guard = session.current;
      if (!actorId || !collectionId || !canAdd || guard.actorId !== actorId) {
        toast.error("Bạn không có quyền tải tài liệu lên.");
        return "failed";
      }
      const owner = { actorId, collectionId };
      let outcome: RetryOutcome = "failed";

      const ran = await runExclusive(async () => {
        const key = crypto.randomUUID();
        setItems((all) => [
          ...all.filter((item) => item.documentId !== documentId),
          {
            scope: scopeOf(actorId, collectionId),
            key,
            file: new File([], name),
            uploadSessionId: "",
            documentId,
            status: "registering",
            loadedBytes: 0,
            totalBytes: 0,
            error: null,
          },
        ]);

        try {
          await documentsApi.finalize(documentId);
          if (!isCurrent(session, guard)) return;
          registered(owner, key, documentId, name);
          outcome = "registered";
        } catch (error) {
          if (!isCurrent(session, guard)) return;
          const status = error instanceof DocumentApiError ? error.statusCode : 0;
          if (status === 409) {
            // Nothing staged for this session: drop the placeholder and ask for the file.
            setItems((all) => all.filter((item) => item.key !== key));
            outcome = "needs-file";
            return;
          }
          patch(key, {
            status: "failed",
            error: errorMessage(error, "Không thể đăng ký tài liệu."),
          });
          if (status === 404) {
            invalidateDocumentScope(queryClient, owner.actorId, owner.collectionId);
            outcome = "gone";
          }
        }
      });
      return ran ? outcome : "busy";
    },
    [actorId, collectionId, canAdd, session, runExclusive, registered, patch, queryClient],
  );

  /** Stage the reselected file under the original UploadSessionId, then finalize. */
  const restage = useCallback(
    async (documentId: string, file: File) => {
      const guard = session.current;
      if (!actorId || !collectionId || !canAdd || guard.actorId !== actorId) {
        toast.error("Bạn không có quyền tải tài liệu lên.");
        return;
      }

      // Retry must reuse the original UploadSessionId; never invent a new one.
      const uploadSessionId = sessionStorage.getItem(
        storageKey(actorId, documentId),
      );
      if (!uploadSessionId) {
        toast.error("Không còn UploadSessionId. Hãy tạo upload intent mới.");
        return;
      }

      const validationError = validateDocumentFile(file);
      if (validationError) {
        toast.error(validationError);
        return;
      }

      await runExclusive(async () => {
        const key = crypto.randomUUID();
        setItems((all) => [
          ...all.filter((item) => item.documentId !== documentId),
          {
            scope: scopeOf(actorId, collectionId),
            key,
            file,
            uploadSessionId,
            documentId,
            status: "uploading",
            loadedBytes: 0,
            totalBytes: file.size,
            error: null,
          },
        ]);
        await transfer(
          guard,
          { actorId, collectionId },
          key,
          documentId,
          uploadSessionId,
          file,
        );
      });
    },
    [actorId, collectionId, canAdd, session, runExclusive, transfer],
  );

  /** Cancel a queued file, or abort the byte transfer of the active one. */
  const cancel = useCallback(
    (key: string) => {
      const controller = controllers.current.get(key);
      if (controller) {
        controller.abort();
        return;
      }
      cancelled.current.add(key);
      setItems((all) =>
        all.map((item) =>
          item.key === key && item.status === "queued"
            ? { ...item, status: "failed", error: CANCELLED_MESSAGE }
            : item,
        ),
      );
    },
    [],
  );

  /** Remove finished rows from the visible scope; active transfers stay. */
  const clearFinished = useCallback(() => {
    setItems((all) =>
      all.filter(
        (item) => item.scope !== scope || !FINISHED.includes(item.status),
      ),
    );
  }, [scope]);

  return {
    // Only show transfers that belong to the visible actor and collection.
    items: items.filter((item) => item.scope === scope) as UploadQueueItem[],
    running,
    enqueueFiles,
    retry,
    restage,
    cancel,
    clearFinished,
  };
}

function isCurrent(
  session: RefObject<KnowledgeHubSession>,
  guard: KnowledgeHubSession,
) {
  return guard === session.current;
}
