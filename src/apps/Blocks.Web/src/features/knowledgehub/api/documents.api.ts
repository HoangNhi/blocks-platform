import api, { type ApiResponse } from "@/lib/api";
import { API_ENDPOINTS } from "@/config/constants";
import type {
  DocumentDeleteDto,
  DocumentDto,
  DocumentListParams,
  DocumentPageDto,
  DocumentUploadIntentDto,
  DocumentUploadIntentRequest,
} from "../types/documents.types";

export class DocumentApiError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "DocumentApiError";
  }
}

function unwrap<T>(result: ApiResponse<T>): T {
  if (!result.Success) {
    throw new DocumentApiError(
      result.StatusCode,
      result.Message || "Không thể thực hiện yêu cầu.",
    );
  }
  if (result.Data == null) {
    throw new Error("Phản hồi KnowledgeHub không có dữ liệu.");
  }
  return result.Data;
}

function ensureSuccess(result: ApiResponse<unknown>): void {
  if (!result.Success) {
    throw new DocumentApiError(
      result.StatusCode,
      result.Message || "Không thể thực hiện yêu cầu.",
    );
  }
}

export const documentsApi = {
  list: async (
    collectionId: string,
    params: DocumentListParams,
    signal?: AbortSignal,
  ) =>
    unwrap<DocumentPageDto>(
      await api.get<DocumentPageDto>(
        API_ENDPOINTS.KnowledgeHub.COLLECTION_DOCUMENTS(collectionId),
        { params, signal },
      ),
    ),

  createUploadIntent: async (
    collectionId: string,
    body: DocumentUploadIntentRequest,
  ) =>
    unwrap<DocumentUploadIntentDto>(
      await api.post<DocumentUploadIntentDto>(
        API_ENDPOINTS.KnowledgeHub.COLLECTION_UPLOAD_INTENTS(collectionId),
        body,
      ),
    ),

  stage: async (
    uploadSessionId: string,
    file: File,
    onProgress: (loaded: number, total: number) => void,
    signal?: AbortSignal,
  ) => {
    const form = new FormData();
    form.append("files", file);
    form.append("FolderName", uploadSessionId);

    const result = await api.postMultipart<unknown>(
      API_ENDPOINTS.File.UploadFile.POST,
      form,
      {
        signal,
        timeout: 120000,
        headers: {
          "X-Upload-Purpose": "KnowledgeHubDocument",
        },
        onUploadProgress: (event) =>
          onProgress(event.loaded, event.total ?? file.size),
      },
    );

    // FileService stage returns BaseResponse without Data on success.
    ensureSuccess(result);
  },

  finalize: async (documentId: string) =>
    unwrap<DocumentDto>(
      await api.post<DocumentDto>(
        API_ENDPOINTS.KnowledgeHub.DOCUMENT_FINALIZE(documentId),
      ),
    ),

  download: async (documentId: string, signal?: AbortSignal): Promise<Blob> => {
    const response = await api.downloadFile(
      API_ENDPOINTS.KnowledgeHub.DOCUMENT_DOWNLOAD(documentId),
      {
        signal,
        timeout: 120000,
        unwrapBlobErrors: true,
      },
    );
    return response.data as Blob;
  },

  remove: async (documentId: string) =>
    unwrap<DocumentDeleteDto>(
      await api.delete<DocumentDeleteDto>(
        API_ENDPOINTS.KnowledgeHub.DOCUMENT(documentId),
      ),
    ),
};
