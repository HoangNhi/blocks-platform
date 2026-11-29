import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import axios from "axios";
import { KnowledgeHubCacheBoundary } from "./KnowledgeHubCacheBoundary";
import { useDocumentUploads } from "./useDocumentUploads";
import { documentKeys } from "./document-query-keys";
import { collectionKeys } from "./collection-query-keys";
import { DocumentApiError, documentsApi } from "../api/documents.api";
import type { DocumentDto } from "../types/documents.types";

const authState: {
  user: { Id: string } | null;
  isAuthenticated: boolean;
  loading: boolean;
} = { user: { Id: "actor-a" }, isAuthenticated: true, loading: false };

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => authState,
}));

vi.mock("../api/documents.api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/documents.api")>();
  return {
    ...actual,
    documentsApi: {
      createUploadIntent: vi.fn(),
      stage: vi.fn(),
      finalize: vi.fn(),
    },
  };
});

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

const intentApi = vi.mocked(documentsApi.createUploadIntent);
const stageApi = vi.mocked(documentsApi.stage);
const finalizeApi = vi.mocked(documentsApi.finalize);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const txt = (name: string, body = "hello") =>
  new File([body], name, { type: "text/plain" });

const docDto = (id: string): DocumentDto => ({
  Id: id,
  CollectionId: "col-a",
  Title: "a",
  OriginalFileName: "a.txt",
  FileExtension: ".txt",
  ContentType: "text/plain",
  SizeBytes: 5,
  RegistrationStatus: "REGISTERED",
  CreatedAt: "2026-11-20T00:00:00Z",
  UpdatedAt: "2026-11-20T00:00:00Z",
  RegisteredAt: "2026-11-20T00:00:00Z",
});

type ProgressFn = (loaded: number, total: number) => void;

function renderUploads(client: QueryClient, actor = "actor-a", collection = "col-a") {
  authState.user = { Id: actor };
  authState.isAuthenticated = true;
  const result = renderHook(
    ({ a, c }: { a: string | null; c: string | null }) =>
      useDocumentUploads(a, c, true),
    {
      initialProps: { a: actor as string | null, c: collection as string | null },
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>
          <KnowledgeHubCacheBoundary>{children}</KnowledgeHubCacheBoundary>
        </QueryClientProvider>
      ),
    },
  );
  return {
    ...result,
    switchActor(next: string | null) {
      authState.user = next ? { Id: next } : null;
      authState.isAuthenticated = Boolean(next);
      result.rerender({ a: next, c: collection });
    },
  };
}

describe("useDocumentUploads", () => {
  let client: QueryClient;
  let intentCount: number;

  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    authState.user = { Id: "actor-a" };
    authState.isAuthenticated = true;
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    intentCount = 0;
    intentApi.mockImplementation(async (_collection, body) => {
      intentCount += 1;
      return {
        DocumentId: "doc-" + intentCount,
        UploadSessionId: body.UploadSessionId,
        RegistrationStatus: "AWAITING_UPLOAD",
      };
    });
    stageApi.mockResolvedValue(undefined);
    finalizeApi.mockImplementation(async (id) => docDto(id));
  });

  it("keeps only one stage request active at a time", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    stageApi
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { result } = renderUploads(client);

    let run!: Promise<void>;
    act(() => {
      run = result.current.enqueueFiles([txt("a.txt"), txt("b.txt")]);
    });
    await waitFor(() => expect(stageApi).toHaveBeenCalledTimes(1));
    expect(result.current.running).toBe(true);

    // A restage while the queue is running must not start a second stage.
    sessionStorage.setItem("kh-upload:actor-a:doc-other", "session-other");
    await act(async () => {
      await result.current.restage("doc-other", txt("c.txt"));
    });
    expect(toast.error).toHaveBeenCalledWith(
      "Đang có tệp được tải lên; vui lòng chờ.",
    );
    expect(stageApi).toHaveBeenCalledTimes(1);

    await act(async () => {
      first.resolve();
    });
    await waitFor(() => expect(stageApi).toHaveBeenCalledTimes(2));

    await act(async () => {
      second.resolve();
      await run;
    });
    expect(result.current.items.map((item) => item.status)).toEqual([
      "registered",
      "registered",
    ]);
    expect(result.current.running).toBe(false);
  });

  it("reports progress from onUploadProgress", async () => {
    const stage = deferred<void>();
    let progress: ProgressFn | undefined;
    stageApi.mockImplementationOnce((_id, _file, onProgress) => {
      progress = onProgress;
      return stage.promise;
    });
    const { result } = renderUploads(client);
    const file = txt("a.txt", "0123456789");

    let run!: Promise<void>;
    act(() => {
      run = result.current.enqueueFiles([file]);
    });
    await waitFor(() => expect(progress).toBeDefined());

    act(() => progress!(4, 10));
    expect(result.current.items[0]).toMatchObject({
      status: "uploading",
      loadedBytes: 4,
      totalBytes: 10,
    });

    await act(async () => {
      stage.resolve();
      await run;
    });
  });

  it("treats 100% transfer as registering until finalize; only finalize success invalidates", async () => {
    const finalize = deferred<DocumentDto>();
    finalizeApi.mockReturnValueOnce(finalize.promise);
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const { result } = renderUploads(client);

    let run!: Promise<void>;
    act(() => {
      run = result.current.enqueueFiles([txt("a.txt")]);
    });
    await waitFor(() => expect(finalizeApi).toHaveBeenCalledWith("doc-1"));

    expect(result.current.items[0].status).toBe("registering");
    expect(result.current.items[0].loadedBytes).toBe(5);
    expect(invalidate).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();

    await act(async () => {
      finalize.resolve(docDto("doc-1"));
      await run;
    });
    expect(result.current.items[0].status).toBe("registered");
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: documentKeys.collection("actor-a", "col-a"),
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: collectionKeys.detail("actor-a", "col-a"),
    });
    expect(toast.success).toHaveBeenCalledWith("Đã tải và đăng ký a.txt");
    expect(sessionStorage.getItem("kh-upload:actor-a:doc-1")).toBeNull();
  });

  it("marks finalize failure as failed without invalidation", async () => {
    finalizeApi.mockRejectedValueOnce(new Error("Không thể đăng ký tài liệu."));
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const { result } = renderUploads(client);

    await act(async () => {
      await result.current.enqueueFiles([txt("a.txt")]);
    });
    expect(result.current.items[0]).toMatchObject({
      status: "failed",
      error: "Không thể đăng ký tài liệu.",
    });
    expect(invalidate).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("ignores actor A's late response after actor B logs in", async () => {
    const finalize = deferred<DocumentDto>();
    finalizeApi.mockReturnValueOnce(finalize.promise);
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const { result, switchActor } = renderUploads(client);

    let run!: Promise<void>;
    act(() => {
      run = result.current.enqueueFiles([txt("a.txt")]);
    });
    await waitFor(() => expect(finalizeApi).toHaveBeenCalled());
    expect(result.current.items).toHaveLength(1);

    switchActor("actor-b");
    expect(result.current.items).toEqual([]);

    await act(async () => {
      finalize.resolve(docDto("doc-1"));
      await run;
    });
    expect(invalidate).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
    expect(result.current.items).toEqual([]);
  });

  it("shows the whole batch upfront: valid files queued, invalid files failed", async () => {
    const first = deferred<void>();
    stageApi.mockReturnValueOnce(first.promise);
    const { result } = renderUploads(client);

    let run!: Promise<void>;
    act(() => {
      run = result.current.enqueueFiles([
        txt("a.txt"),
        txt("bad.docx"),
        txt("b.txt"),
      ]);
    });
    expect(result.current.items.map((item) => item.file.name)).toEqual([
      "a.txt",
      "bad.docx",
      "b.txt",
    ]);
    expect(result.current.items[1]).toMatchObject({
      status: "failed",
      error: "Chỉ chấp nhận PDF, Markdown và TXT.",
    });
    expect(result.current.items[2].status).toBe("queued");

    await waitFor(() => expect(stageApi).toHaveBeenCalledTimes(1));
    expect(result.current.items.map((item) => item.status)).toEqual([
      "uploading",
      "failed",
      "queued",
    ]);
    expect(intentApi).toHaveBeenCalledTimes(1);

    await act(async () => {
      first.resolve();
      await run;
    });
    expect(result.current.items.map((item) => item.status)).toEqual([
      "registered",
      "failed",
      "registered",
    ]);
    expect(intentApi).toHaveBeenCalledTimes(2);
  });

  it("cancelling a queued file skips its upload intent", async () => {
    const first = deferred<void>();
    stageApi.mockReturnValueOnce(first.promise);
    const { result } = renderUploads(client);

    let run!: Promise<void>;
    act(() => {
      run = result.current.enqueueFiles([
        txt("a.txt"),
        txt("b.txt"),
        txt("c.txt"),
      ]);
    });
    await waitFor(() => expect(stageApi).toHaveBeenCalledTimes(1));

    const queued = result.current.items[1];
    expect(queued.status).toBe("queued");
    act(() => result.current.cancel(queued.key));
    expect(result.current.items[1]).toMatchObject({
      status: "failed",
      error: "Đã hủy tải lên.",
    });

    await act(async () => {
      first.resolve();
      await run;
    });
    expect(intentApi).toHaveBeenCalledTimes(2);
    expect(intentApi.mock.calls.map((call) => call[1].OriginalFileName)).toEqual(
      ["a.txt", "c.txt"],
    );
    expect(result.current.items.map((item) => item.status)).toEqual([
      "registered",
      "failed",
      "registered",
    ]);
  });

  it("cancelling the uploading file aborts its stage and continues with the next file", async () => {
    let signal: AbortSignal | undefined;
    stageApi.mockImplementationOnce(
      (_id, _file, _progress, stageSignal) =>
        new Promise<void>((_resolve, reject) => {
          signal = stageSignal;
          stageSignal?.addEventListener("abort", () =>
            reject(new axios.CanceledError()),
          );
        }),
    );
    const { result } = renderUploads(client);

    let run!: Promise<void>;
    act(() => {
      run = result.current.enqueueFiles([txt("a.txt"), txt("b.txt")]);
    });
    await waitFor(() => expect(stageApi).toHaveBeenCalledTimes(1));
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal!.aborted).toBe(false);
    expect(result.current.items[0].status).toBe("uploading");

    await act(async () => {
      result.current.cancel(result.current.items[0].key);
      await run;
    });
    expect(signal!.aborted).toBe(true);
    expect(result.current.items[0]).toMatchObject({
      status: "failed",
      error: "Đã hủy tải lên.",
    });
    expect(result.current.items[1].status).toBe("registered");
    expect(stageApi).toHaveBeenCalledTimes(2);
    expect(finalizeApi).toHaveBeenCalledTimes(1);
    expect(finalizeApi).toHaveBeenCalledWith("doc-2");
    expect(result.current.running).toBe(false);
  });

  it("clearFinished removes registered and failed items but keeps active ones", async () => {
    const stage = deferred<void>();
    stageApi.mockReturnValueOnce(stage.promise);
    const { result } = renderUploads(client);

    let run!: Promise<void>;
    act(() => {
      run = result.current.enqueueFiles([txt("bad.docx"), txt("a.txt")]);
    });
    await waitFor(() => expect(stageApi).toHaveBeenCalledTimes(1));
    expect(result.current.items.map((item) => item.status)).toEqual([
      "failed",
      "uploading",
    ]);

    act(() => result.current.clearFinished());
    expect(result.current.items).toHaveLength(1);
    expect(result.current.items[0].status).toBe("uploading");
    expect(result.current.items[0].file.name).toBe("a.txt");

    await act(async () => {
      stage.resolve();
      await run;
    });
    expect(result.current.items[0].status).toBe("registered");

    act(() => result.current.clearFinished());
    expect(result.current.items).toEqual([]);
  });

  describe("retry (finalize-first)", () => {
    it("registers without restaging when finalize succeeds", async () => {
      sessionStorage.setItem("kh-upload:actor-a:doc-9", "session-9");
      const invalidate = vi.spyOn(client, "invalidateQueries");
      const { result } = renderUploads(client);

      let outcome: string | undefined;
      await act(async () => {
        outcome = await result.current.retry("doc-9", "a.txt");
      });
      expect(outcome).toBe("registered");
      expect(finalizeApi).toHaveBeenCalledWith("doc-9");
      expect(stageApi).not.toHaveBeenCalled();
      expect(intentApi).not.toHaveBeenCalled();
      expect(result.current.items).toHaveLength(1);
      expect(result.current.items[0]).toMatchObject({
        documentId: "doc-9",
        status: "registered",
      });
      expect(invalidate).toHaveBeenCalledWith({
        queryKey: documentKeys.collection("actor-a", "col-a"),
      });
      expect(toast.success).toHaveBeenCalledWith("Đã tải và đăng ký a.txt");
      expect(sessionStorage.getItem("kh-upload:actor-a:doc-9")).toBeNull();
    });

    it("returns needs-file on 409 without staging and drops the placeholder", async () => {
      finalizeApi.mockRejectedValueOnce(
        new DocumentApiError(409, "Chưa có tệp đã tải lên."),
      );
      const invalidate = vi.spyOn(client, "invalidateQueries");
      const { result } = renderUploads(client);

      let outcome: string | undefined;
      await act(async () => {
        outcome = await result.current.retry("doc-9", "a.txt");
      });
      expect(outcome).toBe("needs-file");
      expect(stageApi).not.toHaveBeenCalled();
      expect(result.current.items).toEqual([]);
      expect(invalidate).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();
    });

    it("returns gone on 404, marks the item failed and invalidates", async () => {
      finalizeApi.mockRejectedValueOnce(
        new DocumentApiError(404, "Tài liệu không tồn tại."),
      );
      const invalidate = vi.spyOn(client, "invalidateQueries");
      const { result } = renderUploads(client);

      let outcome: string | undefined;
      await act(async () => {
        outcome = await result.current.retry("doc-9", "a.txt");
      });
      expect(outcome).toBe("gone");
      expect(result.current.items[0]).toMatchObject({
        documentId: "doc-9",
        status: "failed",
        error: "Tài liệu không tồn tại.",
      });
      expect(invalidate).toHaveBeenCalledWith({
        queryKey: documentKeys.collection("actor-a", "col-a"),
      });
      expect(stageApi).not.toHaveBeenCalled();
    });

    it("returns failed on other errors without invalidation", async () => {
      finalizeApi.mockRejectedValueOnce(new Error("Lỗi máy chủ."));
      const invalidate = vi.spyOn(client, "invalidateQueries");
      const { result } = renderUploads(client);

      let outcome: string | undefined;
      await act(async () => {
        outcome = await result.current.retry("doc-9", "a.txt");
      });
      expect(outcome).toBe("failed");
      expect(result.current.items[0]).toMatchObject({
        status: "failed",
        error: "Lỗi máy chủ.",
      });
      expect(invalidate).not.toHaveBeenCalled();
    });

    it("returns busy while a run is active and does not finalize", async () => {
      const stage = deferred<void>();
      stageApi.mockReturnValueOnce(stage.promise);
      const { result } = renderUploads(client);

      let run!: Promise<void>;
      act(() => {
        run = result.current.enqueueFiles([txt("a.txt")]);
      });
      await waitFor(() => expect(stageApi).toHaveBeenCalledTimes(1));

      let outcome: string | undefined;
      await act(async () => {
        outcome = await result.current.retry("doc-other", "x.txt");
      });
      expect(outcome).toBe("busy");
      expect(toast.error).toHaveBeenCalledWith(
        "Đang có tệp được tải lên; vui lòng chờ.",
      );
      expect(finalizeApi).not.toHaveBeenCalledWith("doc-other");

      await act(async () => {
        stage.resolve();
        await run;
      });
    });
  });

  describe("restage", () => {
    it("reuses the stored UploadSessionId and finalizes", async () => {
      finalizeApi.mockRejectedValueOnce(new Error("fail"));
      const { result } = renderUploads(client);
      const file = txt("a.txt");

      await act(async () => {
        await result.current.enqueueFiles([file]);
      });
      expect(result.current.items[0].status).toBe("failed");
      const firstSession = stageApi.mock.calls[0][0];
      expect(sessionStorage.getItem("kh-upload:actor-a:doc-1")).toBe(
        firstSession,
      );
      expect(intentApi.mock.calls[0][1].UploadSessionId).toBe(firstSession);

      await act(async () => {
        await result.current.restage("doc-1", file);
      });
      expect(stageApi).toHaveBeenCalledTimes(2);
      expect(stageApi.mock.calls[1][0]).toBe(firstSession);
      expect(stageApi.mock.calls[1][3]).toBeInstanceOf(AbortSignal);
      expect(intentApi).toHaveBeenCalledTimes(1);
      expect(finalizeApi).toHaveBeenLastCalledWith("doc-1");
      expect(result.current.items).toHaveLength(1);
      expect(result.current.items[0]).toMatchObject({
        documentId: "doc-1",
        uploadSessionId: firstSession,
        status: "registered",
      });
    });

    it("without a stored UploadSessionId shows an error and does not stage", async () => {
      const { result } = renderUploads(client);
      await act(async () => {
        await result.current.restage("doc-missing", txt("a.txt"));
      });
      expect(toast.error).toHaveBeenCalledWith(
        "Không còn UploadSessionId. Hãy tạo upload intent mới.",
      );
      expect(stageApi).not.toHaveBeenCalled();
      expect(finalizeApi).not.toHaveBeenCalled();
    });
  });
});

