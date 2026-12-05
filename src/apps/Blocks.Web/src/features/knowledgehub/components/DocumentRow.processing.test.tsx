// P04 T1 (#8) red tests: the Document List shows the Processing state.
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DocumentRow } from "./DocumentRow";
import { getProcessingLabel } from "./document-format";
import type {
  DocumentDto,
  DocumentProcessing,
  DocumentRegistrationStatus,
} from "../types/documents.types";
import {
  makeDocumentDto,
  makeDocumentProcessing,
} from "../test-utils/document-fixtures";

const processing = makeDocumentProcessing;

function doc(
  status: DocumentRegistrationStatus,
  proc: DocumentProcessing | null,
): DocumentDto {
  return makeDocumentDto({
    RegistrationStatus: status,
    RegisteredAt: status === "REGISTERED" ? "2026-11-20T00:00:00Z" : null,
    Processing: proc,
  });
}

function renderRow(document: DocumentDto) {
  return render(
    <table>
      <tbody>
        <DocumentRow
          document={document}
          canAdd
          canDelete
          needsFile={false}
          retryDisabled={false}
          onDownload={vi.fn()}
          onDelete={vi.fn()}
          onRetry={vi.fn()}
          onReselect={vi.fn()}
        />
      </tbody>
    </table>,
  );
}

describe("getProcessingLabel", () => {
  it("labels a queued Processing Job", () => {
    expect(getProcessingLabel(processing({ State: "QUEUED" }))).toBe(
      "Đang chờ xử lý",
    );
  });

  it("returns null when there is no Processing", () => {
    expect(getProcessingLabel(null)).toBeNull();
    expect(getProcessingLabel(undefined)).toBeNull();
  });
});

describe("DocumentRow Processing state", () => {
  it("shows 'Đang chờ xử lý' for a Registered Document with a queued job", () => {
    renderRow(doc("REGISTERED", processing({ State: "QUEUED" })));

    expect(screen.getByText("Đã lưu")).toBeInTheDocument();
    expect(screen.getByText("Đang chờ xử lý")).toBeInTheDocument();
  });

  it("shows no Processing label for a Document that is not Registered", () => {
    renderRow(doc("REGISTERING", null));

    expect(screen.queryByText("Đang chờ xử lý")).not.toBeInTheDocument();
  });
});
