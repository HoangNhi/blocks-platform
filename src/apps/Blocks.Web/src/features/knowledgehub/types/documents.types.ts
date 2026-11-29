export type DocumentRegistrationStatus =
  | "AWAITING_UPLOAD"
  | "REGISTERING"
  | "REGISTRATION_FAILED"
  | "REGISTERED"
  | "BLOCKED_PARENT_DELETED"
  | "PARENT_DELETED_RETAINED";

/** Statuses the list endpoint accepts as a filter. */
export type DocumentListStatusFilter = Exclude<
  DocumentRegistrationStatus,
  "BLOCKED_PARENT_DELETED" | "PARENT_DELETED_RETAINED"
>;

export interface DocumentDto {
  Id: string;
  CollectionId: string;
  Title: string;
  OriginalFileName: string;
  FileExtension: ".pdf" | ".md" | ".txt";
  ContentType: string;
  SizeBytes: number;
  RegistrationStatus: DocumentRegistrationStatus;
  CreatedAt: string;
  UpdatedAt: string;
  RegisteredAt: string | null;
}

export interface DocumentPageDto {
  Data: DocumentDto[];
  TotalRow: number;
  PageIndex: number;
  PageSize: number;
}

export interface DocumentListParams {
  q?: string;
  registration_status?: DocumentListStatusFilter;
  page_index?: number;
  page_size?: number;
}

export interface DocumentUploadIntentRequest {
  UploadSessionId: string;
  OriginalFileName: string;
  DeclaredSizeBytes: number;
}

export interface DocumentUploadIntentDto {
  DocumentId: string;
  UploadSessionId: string;
  RegistrationStatus: DocumentRegistrationStatus;
}

export interface DocumentDeleteDto {
  Id: string;
  CleanupStatus: "PENDING" | "COMPLETED" | "FAILED";
}

export type UploadQueueStatus =
  | "queued"
  | "creating-intent"
  | "uploading"
  | "registering"
  | "registered"
  | "failed";

export interface UploadQueueItem {
  key: string;
  file: File;
  uploadSessionId: string;
  documentId: string | null;
  status: UploadQueueStatus;
  loadedBytes: number;
  totalBytes: number;
  error?: string | null;
}
