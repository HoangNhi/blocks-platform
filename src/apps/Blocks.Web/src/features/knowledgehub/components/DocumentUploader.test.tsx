import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DocumentUploader } from "./DocumentUploader";

const files = () => [
  new File(["%PDF"], "guide.pdf", { type: "application/pdf" }),
  new File(["# Notes"], "notes.md", { type: "text/markdown" }),
  new File(["plain"], "readme.txt", { type: "text/plain" }),
];

function dropZone() {
  // The heading sits directly inside the element that owns the drag handlers.
  return screen.getByRole("heading", { name: "Kho tài liệu & Import" })
    .parentElement as HTMLElement;
}

describe("DocumentUploader", () => {
  it("accepts only PDF, Markdown and TXT in the file picker", () => {
    render(<DocumentUploader disabled={false} onFilesSelected={vi.fn()} />);

    const input = screen.getByLabelText("Chọn tài liệu để tải lên");
    expect(input).toHaveAttribute("accept", ".pdf,.md,.txt");
    expect(input).toHaveAttribute("multiple");
    expect(screen.getByRole("button", { name: "Chọn tài liệu" })).toBeEnabled();
  });

  it("passes picked files to onFilesSelected", () => {
    const onFilesSelected = vi.fn();
    render(
      <DocumentUploader disabled={false} onFilesSelected={onFilesSelected} />,
    );
    const picked = files();

    fireEvent.change(screen.getByLabelText("Chọn tài liệu để tải lên"), {
      target: { files: picked },
    });

    expect(onFilesSelected).toHaveBeenCalledTimes(1);
    expect(onFilesSelected).toHaveBeenCalledWith(picked);
  });

  it("opens the hidden file input from the button", () => {
    render(<DocumentUploader disabled={false} onFilesSelected={vi.fn()} />);
    const input = screen.getByLabelText(
      "Chọn tài liệu để tải lên",
    ) as HTMLInputElement;
    const click = vi.spyOn(input, "click");

    fireEvent.click(screen.getByRole("button", { name: "Chọn tài liệu" }));

    expect(click).toHaveBeenCalled();
  });

  it("passes dropped files to onFilesSelected", () => {
    const onFilesSelected = vi.fn();
    render(
      <DocumentUploader disabled={false} onFilesSelected={onFilesSelected} />,
    );
    const dropped = files();

    fireEvent.dragOver(dropZone());
    fireEvent.drop(dropZone(), { dataTransfer: { files: dropped } });

    expect(onFilesSelected).toHaveBeenCalledWith(dropped);
  });

  it("ignores drops and disables the picker while disabled", () => {
    const onFilesSelected = vi.fn();
    render(<DocumentUploader disabled onFilesSelected={onFilesSelected} />);

    fireEvent.dragOver(dropZone());
    fireEvent.drop(dropZone(), { dataTransfer: { files: files() } });

    expect(onFilesSelected).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Chọn tài liệu để tải lên")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Chọn tài liệu" })).toBeDisabled();
  });
});
