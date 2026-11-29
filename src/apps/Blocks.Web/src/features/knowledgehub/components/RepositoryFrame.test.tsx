import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RepositoryFrame } from "./RepositoryFrame";
import { KnowledgeHubCacheBoundary } from "../hooks/KnowledgeHubCacheBoundary";
import type { CollectionContentState } from "./CollectionState";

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

function renderFrame({
  state = "ready",
  canAdd = true,
}: { state?: CollectionContentState; canAdd?: boolean } = {}) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <KnowledgeHubCacheBoundary>
        <RepositoryFrame
          state={state}
          actorId="actor-1"
          collectionId={COLLECTION_ID}
          canAdd={canAdd}
          canView
          canDelete={false}
        />
      </KnowledgeHubCacheBoundary>
    </QueryClientProvider>,
  );
}

const pick = (file: File) =>
  fireEvent.change(screen.getByLabelText("Chọn tài liệu để tải lên"), {
    target: { files: [file] },
  });

describe("RepositoryFrame", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    useAuthMock.mockReturnValue({
      user: { Id: "actor-1" },
      isAuthenticated: true,
      loading: false,
    });
    api.list.mockResolvedValue({
      Data: [],
      TotalRow: 0,
      PageIndex: 1,
      PageSize: 20,
    });
  });

  it("renders the real uploader and the server-backed empty list", async () => {
    renderFrame();

    expect(screen.getByRole("button", { name: "Chọn tài liệu" })).toBeEnabled();
    expect(
      await screen.findByText("Chưa có tài liệu phù hợp trong bộ sưu tập này."),
    ).toBeInTheDocument();
    expect(api.list).toHaveBeenCalledWith(
      COLLECTION_ID,
      expect.objectContaining({ page_index: 1 }),
      expect.anything(),
    );
  });

  it("disables the uploader without add permission", () => {
    renderFrame({ canAdd: false });

    expect(screen.getByRole("button", { name: "Chọn tài liệu" })).toBeDisabled();
    expect(screen.getByLabelText("Chọn tài liệu để tải lên")).toBeDisabled();
  });

  it("rejects a wrong extension without creating an upload intent", async () => {
    renderFrame();

    pick(new File(["x"], "slides.docx", { type: "application/msword" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Chỉ chấp nhận PDF, Markdown và TXT.",
    );
    expect(api.createUploadIntent).not.toHaveBeenCalled();
    expect(api.stage).not.toHaveBeenCalled();
  });

  it("rejects a file over 50 MiB without creating an upload intent", async () => {
    renderFrame();
    const file = new File(["x"], "huge.pdf", { type: "application/pdf" });
    Object.defineProperty(file, "size", { value: 52_428_801 });

    pick(file);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Tệp phải lớn hơn 0 và không vượt quá 50 MiB.",
    );
    expect(api.createUploadIntent).not.toHaveBeenCalled();
  });

  it("rejects an empty file without creating an upload intent", async () => {
    renderFrame();

    pick(new File([], "empty.txt", { type: "text/plain" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Tệp phải lớn hơn 0 và không vượt quá 50 MiB.",
    );
    expect(api.createUploadIntent).not.toHaveBeenCalled();
  });

  it("creates an intent, stages bytes, then shows registered only after finalize", async () => {
    let finishFinalize: () => void = () => undefined;
    api.createUploadIntent.mockResolvedValue({
      DocumentId: "doc-1",
      UploadSessionId: "ignored",
      RegistrationStatus: "AWAITING_UPLOAD",
    });
    api.stage.mockImplementation(
      async (
        _session: string,
        file: File,
        onProgress: (loaded: number, total: number) => void,
      ) => {
        onProgress(file.size, file.size);
      },
    );
    api.finalize.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishFinalize = () => resolve({});
        }),
    );
    renderFrame();
    const file = new File(["# Notes"], "notes.md", { type: "text/markdown" });

    pick(file);

    expect(await screen.findByText(/Đang đăng\s*ký/)).toBeInTheDocument();
    expect(screen.queryByText("Đã đăng ký")).not.toBeInTheDocument();
    expect(api.createUploadIntent).toHaveBeenCalledWith(
      COLLECTION_ID,
      expect.objectContaining({
        OriginalFileName: "notes.md",
        DeclaredSizeBytes: file.size,
      }),
    );
    const sessionId = api.createUploadIntent.mock.calls[0][1].UploadSessionId;
    expect(api.stage).toHaveBeenCalledWith(
      sessionId,
      file,
      expect.any(Function),
      expect.any(AbortSignal),
    );

    finishFinalize();

    expect(await screen.findByText("Đã đăng ký")).toBeInTheDocument();
    expect(api.finalize).toHaveBeenCalledWith("doc-1");
    await waitFor(() => expect(toastMock.success).toHaveBeenCalled());
  });

  it("queues later files and lets the user cancel a queued file", async () => {
    let finishStage: () => void = () => undefined;
    api.createUploadIntent.mockImplementation(
      async (_collection: string, body: { OriginalFileName: string }) => ({
        DocumentId: "doc-" + body.OriginalFileName,
        UploadSessionId: "ignored",
        RegistrationStatus: "AWAITING_UPLOAD",
      }),
    );
    api.stage.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishStage = resolve;
        }),
    );
    api.finalize.mockResolvedValue({});
    renderFrame();

    fireEvent.change(screen.getByLabelText("Chọn tài liệu để tải lên"), {
      target: {
        files: [
          new File(["a"], "a.md", { type: "text/markdown" }),
          new File(["b"], "b.md", { type: "text/markdown" }),
        ],
      },
    });

    expect(await screen.findByText(/Đang chờ/)).toBeInTheDocument();
    await waitFor(() => expect(api.stage).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Hủy tải b.md" }));
    expect(await screen.findByText("Đã hủy tải lên.")).toBeInTheDocument();
    expect(screen.queryByText(/Đang chờ/)).not.toBeInTheDocument();

    finishStage();
    expect(await screen.findByText("Đã đăng ký")).toBeInTheDocument();
    expect(api.createUploadIntent).toHaveBeenCalledTimes(1);
    expect(api.stage).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Dọn danh sách" }));
    expect(
      screen.queryByText("Tiến trình tải tài liệu"),
    ).not.toBeInTheDocument();
  });

  it("renders the shared state copy when a collection is unavailable", () => {
    renderFrame({ state: "unavailable" });

    expect(screen.getByRole("alert")).toHaveAttribute(
      "data-state",
      "unavailable",
    );
    expect(
      screen.getByText(
        "Bộ sưu tập không tồn tại hoặc bạn không có quyền truy cập.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Chọn tài liệu" }),
    ).not.toBeInTheDocument();
  });
});
