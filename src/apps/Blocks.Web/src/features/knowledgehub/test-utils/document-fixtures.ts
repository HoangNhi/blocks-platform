// Shared test fixtures for KnowledgeHub Documents.
// When DocumentDto gains a field, add its default here once instead of in every test file.
import type { DocumentDto, DocumentProcessing } from "../types/documents.types";

const AT = "2026-11-20T00:00:00Z";

export function makeDocumentDto(
  overrides: Partial<DocumentDto> = {},
): DocumentDto {
  return {
    Id: "doc-1",
    CollectionId: "col-1",
    Title: "Guide",
    OriginalFileName: "guide.pdf",
    FileExtension: ".pdf",
    ContentType: "application/pdf",
    SizeBytes: 2048,
    RegistrationStatus: "REGISTERED",
    CreatedAt: AT,
    UpdatedAt: AT,
    RegisteredAt: AT,
    Processing: null,
    ...overrides,
  };
}

export function makeDocumentProcessing(
  overrides: Partial<DocumentProcessing> = {},
): DocumentProcessing {
  return {
    State: "QUEUED",
    Stage: null,
    Attempt: 0,
    MaxAttempts: 5,
    ErrorCode: null,
    UpdatedAt: AT,
    Version: 1,
    ...overrides,
  };
}
