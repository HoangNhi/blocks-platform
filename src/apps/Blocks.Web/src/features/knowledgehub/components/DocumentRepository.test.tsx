import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { DocumentRepository } from "./DocumentRepository";
import { KnowledgeHubCacheBoundary } from "../hooks/KnowledgeHubCacheBoundary";
import type {
  DocumentDto,
  DocumentPageDto,
} from "../types/documents.types";
import type { RetryOutcome } from "../hooks/useDocumentUploads";

const useAuthMock = vi.hoisted(() => vi.fn());
const api = vi.hoisted(() => ({
  list: vi.fn(),
  createUploadIntent: vi.fn(),
  stage: vi.fn(),
  finalize: vi.fn(),
  download: vi.fn(),
  remove: vi.fn(),
}));
const toastMock = vi.hoisted(() => ({
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@/hooks/useAuth", () => ({ useAuth: useAuthMock }));
vi.mock("../api/documents.api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/documents.api")>()),
  documentsApi: api,
}));
vi.mock("sonner", () => ({ toast: toastMock }));

const COLLECTION_ID = "col-1";

function doc(patch: Partial<DocumentDto> = {}): DocumentDto {
  return {
    Id: "doc-1",
    CollectionId: COLLECTION_ID,
    Title: "Guide",
    OriginalFileName: "guide.pdf",
    FileExtension: ".pdf",
    ContentType: "application/pdf",
    SizeBytes: 2048,
    RegistrationStatus: "REGISTERED",
    CreatedAt: "2026-11-20T00:00:00Z",
    UpdatedAt: "2026-11-20T00:00:00Z",
    RegisteredAt: "2026-11-20T00:00:00Z",
    ...patch,
  };
}

function page(
  data: DocumentDto[],
  patch: Partial<DocumentPageDto> = {},
): DocumentPageDto {
  return {
    Data: data,
    TotalRow: data.length,
    PageIndex: 1,
    PageSize: 20,
    ...patch,
  };
}

function renderRepository({
  canAdd = true,
  canDelete = true,
  retryDisabled = false,
  onRetry = vi.fn<(id: string, name: string) => Promise<RetryOutcome>>(
    async () => "registered",
  ),
  onReselect = vi.fn<(id: string, file: File) => Promise<void>>(
    async () => undefined,
  ),
} = {}) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <KnowledgeHubCacheBoundary>
        <DocumentRepository
          actorId="actor-1"
          collectionId={COLLECTION_ID}
          canAdd={canAdd}
          canView
          canDelete={canDelete}
          retryDisabled={retryDisabled}
          onRetry={onRetry}
          onReselect={onReselect}
        />
      </KnowledgeHubCacheBoundary>
    </QueryClientProvider>,
  );
}

const lastParams = () => api.list.mock.calls.at(-1)?.[1];

const failedDoc = () =>
  doc({
    Id: "doc-2",
    Title: "Draft",
    OriginalFileName: "draft.md",
    FileExtension: ".md",
    RegistrationStatus: "REGISTRATION_FAILED",
    RegisteredAt: null,
  });

describe("DocumentRepository", () => {
  beforeAll(() => {
    // Radix Select relies on pointer capture APIs that jsdom lacks.
    const proto = Element.prototype as unknown as Record<string, unknown>;
    proto.hasPointerCapture ??= () => false;
    proto.setPointerCapture ??= () => undefined;
    proto.releasePointerCapture ??= () => undefined;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    useAuthMock.mockReturnValue({
      user: { Id: "actor-1" },
      isAuthenticated: true,
      loading: false,
    });
  });

  it("shows a skeleton while loading", () => {
    api.list.mockReturnValue(new Promise(() => undefined));
    const { container } = renderRepository();

    expect(
      container.querySelectorAll('[data-slot="skeleton"]').length,
    ).toBeGreaterThan(0);
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("shows the empty state", async () => {
    api.list.mockResolvedValue(page([]));
    renderRepository();

    expect(
      await screen.findByText("Chưa có tài liệu phù hợp trong bộ sưu tập này."),
    ).toBeInTheDocument();
  });

  it("shows an error with Thử lại that refetches", async () => {
    api.list
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValue(page([doc()]));
    renderRepository();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Không thể tải danh sách tài liệu.");
    fireEvent.click(within(alert).getByRole("button", { name: "Thử lại" }));

    expect(await screen.findByText("Guide")).toBeInTheDocument();
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it("sends search and paging to the server and resets page on search", async () => {
    api.list.mockResolvedValue(page([doc()], { TotalRow: 25 }));
    renderRepository();

    await screen.findByText("Guide");
    expect(api.list).toHaveBeenLastCalledWith(
      COLLECTION_ID,
      {
        q: undefined,
        registration_status: undefined,
        page_index: 1,
        page_size: 20,
      },
      expect.anything(),
    );

    const next = screen.getByRole("button", { name: "Trang sau" });
    expect(screen.getByRole("button", { name: "Trang trước" })).toBeDisabled();
    await waitFor(() => expect(next).toBeEnabled());
    fireEvent.click(next);
    await waitFor(() =>
      expect(lastParams()).toMatchObject({ page_index: 2 }),
    );

    fireEvent.change(screen.getByLabelText("Tìm tài liệu theo tên"), {
      target: { value: "guide" },
    });
    await waitFor(() =>
      expect(lastParams()).toEqual({
        q: "guide",
        registration_status: undefined,
        page_index: 1,
        page_size: 20,
      }),
    );
  });

  it("disables Trang sau on the last page", async () => {
    api.list.mockResolvedValue(page([doc()], { TotalRow: 20 }));
    renderRepository();

    await screen.findByText("Guide");
    expect(screen.getByRole("button", { name: "Trang sau" })).toBeDisabled();
  });

  it("sends the status filter to the server", async () => {
    api.list.mockResolvedValue(page([doc()]));
    renderRepository();
    await screen.findByText("Guide");

    const trigger = screen.getByRole("combobox", { name: "Lọc trạng thái" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(
      await screen.findByRole("option", { name: "Đăng ký thất bại" }),
    );

    await waitFor(() =>
      expect(lastParams()).toMatchObject({
        registration_status: "REGISTRATION_FAILED",
        page_index: 1,
      }),
    );
  });

  it("applies row permissions to the listed documents", async () => {
    api.list.mockResolvedValue(
      page([
        doc(),
        doc({
          Id: "doc-2",
          Title: "Draft",
          OriginalFileName: "draft.md",
          FileExtension: ".md",
          RegistrationStatus: "REGISTRATION_FAILED",
          RegisteredAt: null,
        }),
      ]),
    );
    renderRepository({ canAdd: false, canDelete: false });
    await screen.findByText("Guide");

    expect(
      screen.getByRole("button", { name: "Tải xuống Guide" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Xóa Guide" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Tải xuống Draft" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Thử lại Draft" }),
    ).not.toBeInTheDocument();
  });

  it.each(["PENDING", "FAILED"] as const)(
    "reports cleanup %s as a warning toast, not a delete failure",
    async (cleanup) => {
      api.list.mockResolvedValue(page([doc()]));
      api.remove.mockResolvedValue({ Id: "doc-1", CleanupStatus: cleanup });
      renderRepository();

      fireEvent.click(await screen.findByRole("button", { name: "Xóa Guide" }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Xóa tài liệu" }),
      );

      await waitFor(() => expect(toastMock.warning).toHaveBeenCalledTimes(1));
      expect(api.remove).toHaveBeenCalledWith("doc-1");
      expect(toastMock.error).not.toHaveBeenCalled();
      expect(toastMock.success).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
      );
      expect(screen.queryByText(/Không thể xóa/)).not.toBeInTheDocument();
    },
  );

  it("reports a completed delete as success", async () => {
    api.list.mockResolvedValue(page([doc()]));
    api.remove.mockResolvedValue({ Id: "doc-1", CleanupStatus: "COMPLETED" });
    renderRepository();

    fireEvent.click(await screen.findByRole("button", { name: "Xóa Guide" }));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Xóa tài liệu",
      }),
    );

    await waitFor(() => expect(toastMock.success).toHaveBeenCalledTimes(1));
    expect(toastMock.warning).not.toHaveBeenCalled();
  });

  it("keeps the dialog open with the error when delete fails", async () => {
    api.list.mockResolvedValue(page([doc()]));
    api.remove.mockRejectedValue(new Error("Không thể xóa tài liệu."));
    renderRepository();

    fireEvent.click(await screen.findByRole("button", { name: "Xóa Guide" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Xóa tài liệu" }),
    );

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Không thể xóa tài liệu.",
    );
    expect(toastMock.warning).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("debounces search for 300 ms before querying the server", async () => {
    api.list.mockResolvedValue(page([doc()]));
    renderRepository();
    await screen.findByText("Guide");
    const before = api.list.mock.calls.length;

    vi.useFakeTimers({ shouldAdvanceTime: true });
    const input = screen.getByLabelText("Tìm tài liệu theo tên");
    fireEvent.change(input, { target: { value: "g" } });
    fireEvent.change(input, { target: { value: "gu" } });
    fireEvent.change(input, { target: { value: "guide" } });
    expect(input).toHaveValue("guide");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(
      api.list.mock.calls.slice(before).some((call) => call[1].q),
    ).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    await waitFor(() =>
      expect(lastParams()).toMatchObject({ q: "guide", page_index: 1 }),
    );
    const queries = api.list.mock.calls
      .slice(before)
      .map((call) => call[1].q)
      .filter(Boolean);
    expect(queries).toEqual(["guide"]);
  });

  it("shows the Ngày tải lên column", async () => {
    api.list.mockResolvedValue(page([doc()]));
    renderRepository();
    await screen.findByText("Guide");

    expect(
      screen.getByRole("columnheader", { name: "Ngày tải lên" }),
    ).toBeInTheDocument();
  });

  it("switches a row to reselect the file when retry needs the file", async () => {
    api.list.mockResolvedValue(page([failedDoc()]));
    const onRetry = vi.fn<(id: string, name: string) => Promise<RetryOutcome>>(
      async () => "needs-file",
    );
    const onReselect = vi.fn<(id: string, file: File) => Promise<void>>(
      async () => undefined,
    );
    renderRepository({ onRetry, onReselect });

    fireEvent.click(await screen.findByRole("button", { name: "Thử lại Draft" }));
    expect(onRetry).toHaveBeenCalledWith("doc-2", "draft.md");

    expect(
      await screen.findByRole("button", { name: "Chọn lại tệp gốc cho Draft" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Chưa có tệp đã tải lên cho phiên này. Hãy chọn lại tệp gốc.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Thử lại Draft" }),
    ).not.toBeInTheDocument();

    const file = new File(["# d"], "draft.md", { type: "text/markdown" });
    fireEvent.change(screen.getByLabelText("Chọn lại tệp Draft"), {
      target: { files: [file] },
    });
    expect(onReselect).toHaveBeenCalledWith("doc-2", file);
    expect(
      await screen.findByRole("button", { name: "Thử lại Draft" }),
    ).toBeInTheDocument();
  });

  it.each<RetryOutcome>(["registered", "gone", "failed", "busy"])(
    "keeps the retry button when retry resolves %s",
    async (outcome) => {
      api.list.mockResolvedValue(page([failedDoc()]));
      const onRetry = vi.fn<
        (id: string, name: string) => Promise<RetryOutcome>
      >(async () => outcome);
      renderRepository({ onRetry });

      fireEvent.click(
        await screen.findByRole("button", { name: "Thử lại Draft" }),
      );
      await waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1));
      expect(
        screen.getByRole("button", { name: "Thử lại Draft" }),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Chọn lại tệp gốc cho Draft" }),
      ).not.toBeInTheDocument();
    },
  );

  it("disables row retry while an upload run is active", async () => {
    api.list.mockResolvedValue(page([failedDoc()]));
    renderRepository({ retryDisabled: true });

    expect(
      await screen.findByRole("button", { name: "Thử lại Draft" }),
    ).toBeDisabled();
  });
});
