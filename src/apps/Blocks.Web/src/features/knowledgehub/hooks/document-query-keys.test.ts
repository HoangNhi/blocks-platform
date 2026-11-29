import { describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { documentKeys, invalidateDocumentScope } from "./document-query-keys";
import { collectionKeys } from "./collection-query-keys";

describe("documentKeys", () => {
  it("separates actors", () => {
    expect(documentKeys.actor("actor-a")).not.toEqual(documentKeys.actor("actor-b"));
    expect(documentKeys.collection("actor-a", "col-1")).not.toEqual(
      documentKeys.collection("actor-b", "col-1"),
    );
    expect(documentKeys.list("actor-a", "col-1", {})).not.toEqual(
      documentKeys.list("actor-b", "col-1", {}),
    );
  });

  it("separates collections for the same actor", () => {
    expect(documentKeys.collection("actor-a", "col-a")).not.toEqual(
      documentKeys.collection("actor-a", "col-b"),
    );
    expect(documentKeys.list("actor-a", "col-a", { page_index: 1 })).not.toEqual(
      documentKeys.list("actor-a", "col-b", { page_index: 1 }),
    );
  });

  it("nests list under collection under actor and stays apart from collection keys", () => {
    const list = documentKeys.list("actor-a", "col-a", { q: "x" });
    expect(list.slice(0, 3)).toEqual([...documentKeys.collection("actor-a", "col-a")]);
    expect(list.slice(0, 2)).toEqual([...documentKeys.actor("actor-a")]);
    expect(documentKeys.actor("actor-a")[0]).not.toBe(collectionKeys.actor("actor-a")[0]);
  });

  it("invalidateDocumentScope refreshes only the actor's collection scope", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    invalidateDocumentScope(client, "actor-a", "col-a");
    expect(spy).toHaveBeenCalledWith({ queryKey: documentKeys.collection("actor-a", "col-a") });
    expect(spy).toHaveBeenCalledWith({ queryKey: collectionKeys.detail("actor-a", "col-a") });
    expect(spy).toHaveBeenCalledWith({ queryKey: collectionKeys.lists("actor-a") });
    expect(spy).toHaveBeenCalledTimes(3);
  });
});
