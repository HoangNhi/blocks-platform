import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useDocuments } from "./useDocuments";
import { documentsApi } from "../api/documents.api";
import type { DocumentPageDto } from "../types/documents.types";

vi.mock("../api/documents.api", () => ({
  documentsApi: { list: vi.fn() },
}));

const listApi = vi.mocked(documentsApi.list);

const page: DocumentPageDto = { Data: [], TotalRow: 0, PageIndex: 1, PageSize: 20 };

function wrapperFor(client: QueryClient) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

describe("useDocuments", () => {
  let client: QueryClient;

  beforeEach(() => {
    vi.clearAllMocks();
    listApi.mockResolvedValue(page);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  it.each([
    ["actor", null, "col-a", true],
    ["collection", "actor-a", null, true],
    ["canView", "actor-a", "col-a", false],
  ] as const)("does not call the API when %s is missing", async (_label, actor, collection, canView) => {
    const { result } = renderHook(
      () => useDocuments(actor, collection, canView, { page_index: 1 }),
      { wrapper: wrapperFor(client) },
    );
    await Promise.resolve();
    expect(result.current.fetchStatus).toBe("idle");
    expect(listApi).not.toHaveBeenCalled();
  });

  it("calls the API with collection and params when everything is present", async () => {
    const params = { q: "abc", page_index: 2, page_size: 10 };
    const { result } = renderHook(
      () => useDocuments("actor-a", "col-a", true, params),
      { wrapper: wrapperFor(client) },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(listApi).toHaveBeenCalledTimes(1);
    expect(listApi).toHaveBeenCalledWith("col-a", params, expect.any(AbortSignal));
    expect(result.current.data).toEqual(page);
  });
});
