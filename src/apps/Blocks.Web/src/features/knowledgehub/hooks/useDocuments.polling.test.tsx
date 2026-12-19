// P04 T3 (#10) red tests: the Document List refetches only while Processing is active.
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDocuments } from "./useDocuments";
import { documentsApi } from "../api/documents.api";
import type {
  DocumentPageDto,
  DocumentProcessing,
  ProcessingState,
} from "../types/documents.types";
import {
  makeDocumentDto,
  makeDocumentProcessing,
} from "../test-utils/document-fixtures";

vi.mock("../api/documents.api", () => ({
  documentsApi: { list: vi.fn() },
}));

const listApi = vi.mocked(documentsApi.list);
const PARAMS = { page_index: 1 };

function pageOf(...jobs: (DocumentProcessing | null)[]): DocumentPageDto {
  return {
    Data: jobs.map((Processing, i) =>
      makeDocumentDto({ Id: `doc-${i}`, Processing }),
    ),
    TotalRow: jobs.length,
    PageIndex: 1,
    PageSize: 20,
  };
}

const job = (State: ProcessingState) => makeDocumentProcessing({ State });

// Đồng hồ giả: "tua" thời gian thay vì chờ 3 giây thật. Bản Async còn cho các
// promise (kết quả API giả) chạy xong giữa các mốc; act() để React cập nhật state.
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("useDocuments polling", () => {
  let client: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    listApi.mockReset();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    client.clear();
    vi.useRealTimers();
  });

  async function renderList() {
    const view = renderHook(
      () => useDocuments("actor-a", "col-a", true, PARAMS),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    await advance(0);
    expect(listApi).toHaveBeenCalledTimes(1);
    return view;
  }

  it.each(["QUEUED", "RUNNING"] as const)(
    "refetches every 3 seconds while a job is %s",
    async (state) => {
      // Một job đang chạy nằm sau một job đã xong: phải xét mọi dòng, không chỉ dòng đầu.
      listApi.mockResolvedValue(pageOf(job("SUCCEEDED"), null, job(state)));
      await renderList();

      await advance(2900);
      expect(listApi).toHaveBeenCalledTimes(1);
      await advance(200);
      expect(listApi).toHaveBeenCalledTimes(2);
      await advance(3000);
      expect(listApi).toHaveBeenCalledTimes(3);
    },
  );

  it.each([
    ["SUCCEEDED", job("SUCCEEDED")],
    ["FAILED", job("FAILED")],
    ["CANCELLED", job("CANCELLED")],
    ["without Processing", null],
  ] as const)("stops refetching once the job is %s", async (_label, last) => {
    listApi.mockResolvedValueOnce(pageOf(job("RUNNING")));
    listApi.mockResolvedValue(pageOf(last));
    await renderList();

    await advance(3100);
    expect(listApi).toHaveBeenCalledTimes(2);

    await advance(30_000);
    expect(
      listApi,
      "no job is active any more: refetchInterval must return false",
    ).toHaveBeenCalledTimes(2);
  });
});
