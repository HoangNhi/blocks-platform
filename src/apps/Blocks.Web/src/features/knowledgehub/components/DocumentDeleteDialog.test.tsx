import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DocumentDeleteDialog } from "./DocumentDeleteDialog";
import type { DocumentDto } from "../types/documents.types";

const target: DocumentDto = {
  Id: "doc-1",
  CollectionId: "col-1",
  Title: "Guide",
  OriginalFileName: "guide.pdf",
  FileExtension: ".pdf",
  ContentType: "application/pdf",
  SizeBytes: 2048,
  RegistrationStatus: "REGISTERED",
  CreatedAt: "2026-11-20T00:00:00Z",
  UpdatedAt: "2026-11-20T00:00:00Z",
  RegisteredAt: "2026-11-20T00:00:00Z",
};

function renderDialog(props: {
  target?: DocumentDto | null;
  pending?: boolean;
  error?: string | null;
}) {
  const onOpenChange = vi.fn();
  const onConfirm = vi.fn();
  render(
    <DocumentDeleteDialog
      target={props.target === undefined ? target : props.target}
      pending={props.pending ?? false}
      error={props.error ?? null}
      onOpenChange={onOpenChange}
      onConfirm={onConfirm}
    />,
  );
  return { onOpenChange, onConfirm };
}

describe("DocumentDeleteDialog", () => {
  it("is closed without a target", () => {
    renderDialog({ target: null });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("shows the target file name and keeps errors inside the dialog", () => {
    renderDialog({ error: "Không thể xóa tài liệu." });

    expect(screen.getByRole("dialog")).toHaveTextContent("guide.pdf");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Không thể xóa tài liệu.",
    );
  });

  it("confirms and cancels while idle", () => {
    const { onOpenChange, onConfirm } = renderDialog({});

    fireEvent.click(screen.getByRole("button", { name: "Xóa tài liệu" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Hủy" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("closes on Escape while idle", () => {
    const { onOpenChange } = renderDialog({});

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("does not dismiss or re-confirm while pending", () => {
    const { onOpenChange, onConfirm } = renderDialog({ pending: true });

    const cancel = screen.getByRole("button", { name: "Hủy" });
    const confirm = screen.getByRole("button", { name: "Đang xóa..." });
    expect(cancel).toBeDisabled();
    expect(confirm).toBeDisabled();

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.click(cancel);
    fireEvent.click(confirm);

    expect(onOpenChange).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
});
