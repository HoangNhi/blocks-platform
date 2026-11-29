import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AxiosResponse, InternalAxiosRequestConfig } from "axios";
import api from "@/lib/api";
import { API_ENDPOINTS } from "@/config/constants";
import { DocumentApiError, documentsApi } from "./documents.api";

const axiosInstance = (api as any).axiosInstance;
const originalAdapter = axiosInstance.defaults.adapter;

const collectionId = "11111111-1111-1111-1111-111111111111";
const documentId = "22222222-2222-2222-2222-222222222222";
const uploadSessionId = "33333333-3333-3333-3333-333333333333";

function captureAdapter(data: unknown = { Success: true, StatusCode: 200 }) {
  const calls: InternalAxiosRequestConfig[] = [];
  axiosInstance.defaults.adapter = async (
    config: InternalAxiosRequestConfig,
  ): Promise<AxiosResponse> => {
    calls.push(config);
    return {
      data,
      status: 200,
      statusText: "OK",
      headers: { "content-type": "application/json" },
      config,
    };
  };
  return calls;
}

beforeEach(() => vi.restoreAllMocks());
afterEach(() => {
  axiosInstance.defaults.adapter = originalAdapter;
});

describe("documentsApi soft HTTP 200 errors", () => {
  it.each([400, 403, 404, 409, 503])(
    "rejects Success=false %s from list",
    async (statusCode) => {
      vi.spyOn(api, "get").mockResolvedValue({
        Success: false,
        StatusCode: statusCode,
        Message: `Error ${statusCode}`,
      } as never);

      await expect(
        documentsApi.list(collectionId, { page_index: 1, page_size: 20 }),
      ).rejects.toMatchObject({
        statusCode,
        message: `Error ${statusCode}`,
      } satisfies Partial<DocumentApiError>);
    },
  );

  it("rejects Success=false from intent, finalize, delete and stage", async () => {
    const failure = { Success: false, StatusCode: 409, Message: "Xung đột" };
    vi.spyOn(api, "post").mockResolvedValue(failure as never);
    vi.spyOn(api, "delete").mockResolvedValue(failure as never);
    vi.spyOn(api, "postMultipart").mockResolvedValue(failure as never);

    await expect(
      documentsApi.createUploadIntent(collectionId, {
        UploadSessionId: uploadSessionId,
        OriginalFileName: "a.pdf",
        DeclaredSizeBytes: 1,
      }),
    ).rejects.toBeInstanceOf(DocumentApiError);
    await expect(documentsApi.finalize(documentId)).rejects.toThrow("Xung đột");
    await expect(documentsApi.remove(documentId)).rejects.toThrow("Xung đột");
    await expect(
      documentsApi.stage(uploadSessionId, new File(["x"], "a.pdf"), vi.fn()),
    ).rejects.toThrow("Xung đột");
  });

  it("passes server list params and signal through", async () => {
    const page = { Data: [], TotalRow: 0, PageIndex: 2, PageSize: 20 };
    const get = vi
      .spyOn(api, "get")
      .mockResolvedValue({ Success: true, StatusCode: 200, Data: page } as never);
    const controller = new AbortController();
    const params = {
      q: "kiến trúc",
      registration_status: "REGISTERED" as const,
      page_index: 2,
      page_size: 20,
    };

    await expect(
      documentsApi.list(collectionId, params, controller.signal),
    ).resolves.toEqual(page);
    expect(get).toHaveBeenCalledWith(
      API_ENDPOINTS.KnowledgeHub.COLLECTION_DOCUMENTS(collectionId),
      { params, signal: controller.signal },
    );
  });
});

describe("documentsApi.stage multipart transport", () => {
  it("sends files and FolderName as FormData with purpose header and no JSON Content-Type", async () => {
    const calls = captureAdapter();
    const file = new File(["hello"], "notes.md", { type: "text/markdown" });

    await documentsApi.stage(uploadSessionId, file, vi.fn());

    expect(calls).toHaveLength(1);
    const config = calls[0];
    expect(config.url).toBe(API_ENDPOINTS.File.UploadFile.POST);
    expect(config.method).toBe("post");
    expect(config.data).toBeInstanceOf(FormData);
    const form = config.data as FormData;
    expect(form.getAll("files")).toHaveLength(1);
    expect((form.get("files") as File).name).toBe("notes.md");
    expect(form.get("FolderName")).toBe(uploadSessionId);

    // Purpose is a request header, never a form field.
    expect(config.headers.get("X-Upload-Purpose")).toBe(
      "KnowledgeHubDocument",
    );
    expect(form.has("X-Upload-Purpose")).toBe(false);
    expect(String(config.headers.get("Content-Type") ?? "")).not.toContain(
      "application/json",
    );
  });

  it("keeps JSON Content-Type for non-FormData requests", async () => {
    const calls = captureAdapter({ Success: true, StatusCode: 200, Data: {} });

    await documentsApi.createUploadIntent(collectionId, {
      UploadSessionId: uploadSessionId,
      OriginalFileName: "a.pdf",
      DeclaredSizeBytes: 1,
    });

    expect(String(calls[0].headers.get("Content-Type"))).toContain(
      "application/json",
    );
  });

  it("passes timeout, signal and onUploadProgress through to Axios", async () => {
    const calls = captureAdapter();
    const controller = new AbortController();
    const onProgress = vi.fn();
    const file = new File(["12345"], "a.txt");

    await documentsApi.stage(uploadSessionId, file, onProgress, controller.signal);

    const config = calls[0];
    expect(config.timeout).toBe(120000);
    expect(config.signal).toBe(controller.signal);
    expect(config.onUploadProgress).toBeTypeOf("function");

    config.onUploadProgress?.({ loaded: 3, total: 5, bytes: 3, lengthComputable: true });
    expect(onProgress).toHaveBeenLastCalledWith(3, 5);

    // Missing total falls back to the real file size, not an invented value.
    config.onUploadProgress?.({ loaded: 4, bytes: 1, lengthComputable: false });
    expect(onProgress).toHaveBeenLastCalledWith(4, file.size);
  });
});

describe("documentsApi.download", () => {
  it("unwraps a JSON error envelope returned as a Blob", async () => {
    const errorBlob = new Blob(
      [
        JSON.stringify({
          Success: false,
          StatusCode: 404,
          Message: "Không tìm thấy tài nguyên",
        }),
      ],
      { type: "application/json" },
    );
    captureAdapter(errorBlob);

    await expect(documentsApi.download(documentId)).rejects.toThrow(
      "Không tìm thấy tài nguyên",
    );
  });

  it("returns the original Blob and passes timeout and signal", async () => {
    const body = new Blob(["%PDF-1.7"], { type: "application/pdf" });
    const calls = captureAdapter(body);
    const controller = new AbortController();

    await expect(
      documentsApi.download(documentId, controller.signal),
    ).resolves.toBe(body);
    expect(calls[0].url).toBe(
      API_ENDPOINTS.KnowledgeHub.DOCUMENT_DOWNLOAD(documentId),
    );
    expect(calls[0].responseType).toBe("blob");
    expect(calls[0].timeout).toBe(120000);
    expect(calls[0].signal).toBe(controller.signal);
  });
});
