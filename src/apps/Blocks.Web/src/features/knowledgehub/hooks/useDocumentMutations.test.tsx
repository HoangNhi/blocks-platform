import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { KnowledgeHubCacheBoundary } from "./KnowledgeHubCacheBoundary";
import { useDocumentMutations } from "./useDocumentMutations";
import { documentKeys } from "./document-query-keys";
import { collectionKeys } from "./collection-query-keys";
import { documentsApi } from "../api/documents.api";
import type { DocumentDeleteDto } from "../types/documents.types";

const authState: {
  user: { Id: string } | null;
  isAuthenticated: boolean;
  loading: boolean;
} = { user: { Id: "actor-a" }, isAuthenticated: true, loading: false };

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => authState,
}));

vi.mock("../api/documents.api", () => ({
  documentsApi: { remove: vi.fn(), download: vi.fn() },
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

const removeApi = vi.mocked(documentsApi.remove);
const downloadApi = vi.mocked(documentsApi.download);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderMutations(client: QueryClient, actor = "actor-a") {
  authState.user = { Id: actor };
  authState.isAuthenticated = true;
  const result = renderHook(
    ({ a }: { a: string | null }) => useDocumentMutations(a, "col-a"),
    {
      initialProps: { a: actor as string | null },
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
      result.rerender({ a: next });
    },
  };
}

describe("useDocumentMutations", () => {
  let client: QueryClient;
  let createObjectURL: ReturnType<typeof vi.fn>;
  let revokeObjectURL: ReturnType<typeof vi.fn>;
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;

  beforeEach(() => {
    vi.clearAllMocks();
    authState.user = { Id: "actor-a" };
    authState.isAuthenticated = true;
    client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    createObjectURL = vi.fn(() => "blob:mock");
    revokeObjectURL = vi.fn();
    URL.createObjectURL = createObjectURL as unknown as typeof URL.createObjectURL;
    URL.revokeObjectURL = revokeObjectURL as unknown as typeof URL.revokeObjectURL;
  });

  afterEach(() => {
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  });

  it.each(["PENDING", "FAILED"] as const)(
    "warns (not errors) when CleanupStatus is %s",
    async (status) => {
      removeApi.mockResolvedValueOnce({ Id: "doc-1", CleanupStatus: status });
      const invalidate = vi.spyOn(client, "invalidateQueries");
      const { result } = renderMutations(client);

      await act(async () => {
        await result.current.deleteDocument("doc-1");
      });
      expect(removeApi).toHaveBeenCalledWith("doc-1");
      expect(toast.warning).toHaveBeenCalledWith(
        "Tài liệu đã được xóa; tệp gốc chưa được dọn và vẫn được giữ lại.",
      );
      expect(toast.error).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();
      expect(invalidate).toHaveBeenCalledWith({
        queryKey: documentKeys.collection("actor-a", "col-a"),
      });
    },
  );

  it("shows success when CleanupStatus is COMPLETED", async () => {
    removeApi.mockResolvedValueOnce({ Id: "doc-1", CleanupStatus: "COMPLETED" });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const { result } = renderMutations(client);

    await act(async () => {
      await result.current.deleteDocument("doc-1");
    });
    expect(toast.success).toHaveBeenCalledWith("Tài liệu đã được xóa thành công.");
    expect(toast.warning).not.toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: collectionKeys.detail("actor-a", "col-a"),
    });
  });

  it("does not invalidate or toast when the actor switches before delete resolves", async () => {
    const pending = deferred<DocumentDeleteDto>();
    removeApi.mockReturnValueOnce(pending.promise);
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const { result, switchActor } = renderMutations(client);

    let run!: Promise<DocumentDeleteDto | null>;
    act(() => {
      run = result.current.deleteDocument("doc-1");
    });
    switchActor("actor-b");

    let resolved: DocumentDeleteDto | null | undefined;
    await act(async () => {
      pending.resolve({ Id: "doc-1", CleanupStatus: "COMPLETED" });
      resolved = await run;
    });
    expect(resolved).toBeNull();
    expect(invalidate).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("downloads through an object URL for the current actor", async () => {
    downloadApi.mockResolvedValueOnce(new Blob(["x"]));
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);
    const { result } = renderMutations(client);

    await act(async () => {
      await result.current.downloadDocument("doc-1", "a.txt");
    });
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock");
    click.mockRestore();
  });

  it("does not create an object URL when the actor changes before the blob resolves", async () => {
    const pending = deferred<Blob>();
    downloadApi.mockReturnValueOnce(pending.promise);
    const { result, switchActor } = renderMutations(client);

    let run!: Promise<void>;
    act(() => {
      run = result.current.downloadDocument("doc-1", "a.txt");
    });
    switchActor("actor-b");

    await act(async () => {
      pending.resolve(new Blob(["secret"]));
      await run;
    });
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });
});
