import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DocumentRow } from "./DocumentRow";
import type {
  DocumentDto,
  DocumentRegistrationStatus,
} from "../types/documents.types";

function doc(status: DocumentRegistrationStatus): DocumentDto {
  return {
    Id: "doc-" + status,
    CollectionId: "col-1",
    Title: "Guide",
    OriginalFileName: "guide.pdf",
    FileExtension: ".pdf",
    ContentType: "application/pdf",
    SizeBytes: 2048,
    RegistrationStatus: status,
    CreatedAt: "2026-11-20T00:00:00Z",
    UpdatedAt: "2026-11-20T00:00:00Z",
    RegisteredAt: status === "REGISTERED" ? "2026-11-20T00:00:00Z" : null,
  };
}

function renderRow(
  status: DocumentRegistrationStatus,
  {
    canAdd = true,
    canDelete = true,
    needsFile = false,
    retryDisabled = false,
  } = {},
) {
  const handlers = {
    onDownload: vi.fn(),
    onDelete: vi.fn(),
    onRetry: vi.fn(),
    onReselect: vi.fn(),
  };
  const document = doc(status);
  const view = render(
    <table>
      <tbody>
        <DocumentRow
          document={document}
          canAdd={canAdd}
          canDelete={canDelete}
          needsFile={needsFile}
          retryDisabled={retryDisabled}
          {...handlers}
        />
      </tbody>
    </table>,
  );
  return {
    document,
    unmount: view.unmount,
    container: view.container,
    ...handlers,
  };
}

const download = () =>
  screen.queryByRole("button", { name: "Tải xuống Guide" });
const remove = () => screen.queryByRole("button", { name: "Xóa Guide" });
const retry = () => screen.queryByRole("button", { name: "Thử lại Guide" });
const reselect = () =>
  screen.queryByRole("button", { name: "Chọn lại tệp gốc cho Guide" });
const NEEDS_FILE_HINT =
  "Chưa có tệp đã tải lên cho phiên này. Hãy chọn lại tệp gốc.";

describe("DocumentRow", () => {
  it.each<DocumentRegistrationStatus>([
    "AWAITING_UPLOAD",
    "REGISTERING",
    "REGISTRATION_FAILED",
    "BLOCKED_PARENT_DELETED",
    "PARENT_DELETED_RETAINED",
  ])("has no download or delete for %s", (status) => {
    renderRow(status);
    expect(download()).not.toBeInTheDocument();
    expect(remove()).not.toBeInTheDocument();
  });

  it("offers download and delete for a registered row when allowed", () => {
    const { document, onDownload, onDelete } = renderRow("REGISTERED");

    expect(screen.getByText("Đã lưu")).toBeInTheDocument();
    expect(retry()).not.toBeInTheDocument();

    fireEvent.click(download()!);
    fireEvent.click(remove()!);
    expect(onDownload).toHaveBeenCalledWith(document);
    expect(onDelete).toHaveBeenCalledWith(document);
  });

  it("hides delete for a registered row without delete permission", () => {
    renderRow("REGISTERED", { canDelete: false });
    expect(download()).toBeInTheDocument();
    expect(remove()).not.toBeInTheDocument();
  });

  it.each<DocumentRegistrationStatus>([
    "AWAITING_UPLOAD",
    "REGISTRATION_FAILED",
  ])("offers a finalize-first retry without a file for %s when canAdd", (status) => {
    const { document, onRetry, onReselect } = renderRow(status);
    expect(retry()).toBeEnabled();
    expect(reselect()).not.toBeInTheDocument();
    expect(screen.queryByText(NEEDS_FILE_HINT)).not.toBeInTheDocument();

    fireEvent.click(retry()!);
    expect(onRetry).toHaveBeenCalledWith(document);
    expect(onReselect).not.toHaveBeenCalled();
  });

  it.each<DocumentRegistrationStatus>([
    "AWAITING_UPLOAD",
    "REGISTRATION_FAILED",
  ])("asks to reselect the original file for %s when needsFile", (status) => {
    const { document, onRetry, onReselect } = renderRow(status, {
      needsFile: true,
    });
    expect(retry()).not.toBeInTheDocument();
    expect(reselect()).toBeEnabled();
    expect(screen.getByText(NEEDS_FILE_HINT)).toBeInTheDocument();

    const input = screen.getByLabelText("Chọn lại tệp Guide");
    expect(input).toHaveAttribute("accept", ".pdf,.md,.txt");
    const click = vi.spyOn(input, "click");
    fireEvent.click(reselect()!);
    expect(click).toHaveBeenCalled();

    const file = new File(["%PDF"], "guide.pdf", { type: "application/pdf" });
    fireEvent.change(input, { target: { files: [file] } });
    expect(onReselect).toHaveBeenCalledWith(document, file);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("disables retry and reselect buttons when retryDisabled", () => {
    const { unmount } = renderRow("REGISTRATION_FAILED", {
      retryDisabled: true,
    });
    expect(retry()).toBeDisabled();
    unmount();

    renderRow("REGISTRATION_FAILED", { retryDisabled: true, needsFile: true });
    expect(reselect()).toBeDisabled();
  });

  it("renders the upload timestamp as a vi-VN <time> element", () => {
    const { document, container } = renderRow("REGISTERED");
    // "dd/mm/yyyy hh:mm" in the viewer's local time zone.
    const at = new Date(document.CreatedAt);
    const pad = (value: number) => String(value).padStart(2, "0");
    const expected =
      pad(at.getDate()) +
      "/" +
      pad(at.getMonth() + 1) +
      "/" +
      at.getFullYear() +
      " " +
      pad(at.getHours()) +
      ":" +
      pad(at.getMinutes());

    const time = container.querySelector("time");
    expect(time).not.toBeNull();
    expect(time).toHaveAttribute("dateTime", document.CreatedAt);
    expect(time!.textContent).toBe(expected);
    expect(time!.textContent).not.toBe("");
  });

  it("hides the needs-file hint without add permission", () => {
    renderRow("REGISTRATION_FAILED", { canAdd: false, needsFile: true });
    expect(reselect()).not.toBeInTheDocument();
    expect(screen.queryByText(NEEDS_FILE_HINT)).not.toBeInTheDocument();
  });

  it("hides retry without add permission", () => {
    renderRow("REGISTRATION_FAILED", { canAdd: false });
    expect(retry()).not.toBeInTheDocument();
  });

  it.each<DocumentRegistrationStatus>([
    "REGISTERING",
    "REGISTERED",
    "BLOCKED_PARENT_DELETED",
    "PARENT_DELETED_RETAINED",
  ])("has no retry for %s", (status) => {
    renderRow(status);
    expect(retry()).not.toBeInTheDocument();
  });
});
