import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { UploadProgressList } from "./UploadProgressList";
import type { UploadQueueItem } from "../types/documents.types";

type Status = UploadQueueItem["status"];

function item(patch: Partial<UploadQueueItem>): UploadQueueItem {
  const file = new File(["x"], "guide.pdf", { type: "application/pdf" });
  Object.defineProperty(file, "size", { value: 4096 });
  return {
    key: "item-1",
    file,
    uploadSessionId: "session-1",
    documentId: "doc-1",
    status: "uploading",
    loadedBytes: 0,
    totalBytes: 4096,
    error: null,
    ...patch,
  };
}

describe("UploadProgressList", () => {
  it("renders nothing for an empty queue", () => {
    const { container } = render(<UploadProgressList items={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows real transferred bytes and percent while uploading", () => {
    render(
      <UploadProgressList
        items={[
          item({ status: "uploading", loadedBytes: 1024, totalBytes: 4096 }),
        ]}
      />,
    );

    expect(screen.getByRole("progressbar")).toBeInTheDocument();
    expect(screen.getByText(/1\.0 KiB \/ 4\.0 KiB · 25%/)).toBeInTheDocument();
    expect(screen.queryByText("Đã đăng ký")).not.toBeInTheDocument();
  });

  it("shows registering without a progress bar after bytes are transferred", () => {
    render(
      <UploadProgressList
        items={[item({ status: "registering", loadedBytes: 4096 })]}
      />,
    );

    expect(screen.getByText(/Đang đăng\s*ký/)).toBeInTheDocument();
    expect(
      screen.getByText("Đã truyền bytes. Đang xác nhận và đăng ký tài liệu."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(screen.queryByText("Đã đăng ký")).not.toBeInTheDocument();
  });

  it("shows registered only after finalize", () => {
    render(
      <UploadProgressList
        items={[item({ status: "registered", loadedBytes: 4096 })]}
      />,
    );

    expect(screen.getByText("Đã đăng ký")).toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  });

  it("shows the item error as an alert", () => {
    render(
      <UploadProgressList
        items={[item({ status: "failed", error: "Không thể tải tài liệu." })]}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Không thể tải tài liệu.",
    );
  });

  it("shows Đang chờ for a queued item", () => {
    render(<UploadProgressList items={[item({ status: "queued" })]} />);

    expect(screen.getByText(/Đang chờ/)).toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  });

  it.each<Status>(["queued", "creating-intent", "uploading"])(
    "offers cancel for a %s item",
    (status) => {
      const onCancel = vi.fn();
      render(
        <UploadProgressList
          items={[item({ status, key: "item-7" })]}
          onCancel={onCancel}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Hủy tải guide.pdf" }));
      expect(onCancel).toHaveBeenCalledWith("item-7");
    },
  );

  it.each<Status>(["registering", "registered", "failed"])(
    "has no cancel for a %s item",
    (status) => {
      render(
        <UploadProgressList items={[item({ status })]} onCancel={vi.fn()} />,
      );
      expect(
        screen.queryByRole("button", { name: "Hủy tải guide.pdf" }),
      ).not.toBeInTheDocument();
    },
  );

  it("has no cancel button without onCancel", () => {
    render(<UploadProgressList items={[item({ status: "queued" })]} />);
    expect(
      screen.queryByRole("button", { name: "Hủy tải guide.pdf" }),
    ).not.toBeInTheDocument();
  });

  it.each<Status>(["registered", "failed"])(
    "shows Dọn danh sách when an item is %s",
    (status) => {
      const onClearFinished = vi.fn();
      render(
        <UploadProgressList
          items={[item({ status: "uploading" }), item({ key: "item-2", status })]}
          onClearFinished={onClearFinished}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Dọn danh sách" }));
      expect(onClearFinished).toHaveBeenCalledTimes(1);
    },
  );

  it("hides Dọn danh sách while every item is still active", () => {
    render(
      <UploadProgressList
        items={[
          item({ status: "queued" }),
          item({ key: "item-2", status: "creating-intent" }),
          item({ key: "item-3", status: "uploading" }),
          item({ key: "item-4", status: "registering" }),
        ]}
        onClearFinished={vi.fn()}
      />,
    );
    expect(
      screen.queryByRole("button", { name: "Dọn danh sách" }),
    ).not.toBeInTheDocument();
  });
});
