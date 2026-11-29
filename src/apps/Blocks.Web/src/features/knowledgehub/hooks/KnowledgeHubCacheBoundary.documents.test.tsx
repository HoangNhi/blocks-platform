import { describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { KnowledgeHubCacheBoundary } from "./KnowledgeHubCacheBoundary";
import { documentKeys } from "./document-query-keys";

const authState: {
  user: { Id: string } | null;
  isAuthenticated: boolean;
  loading: boolean;
} = { user: { Id: "actor-a" }, isAuthenticated: true, loading: false };

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => authState,
}));

describe("KnowledgeHubCacheBoundary document cache", () => {
  it("removes the previous actor's document cache on actor switch", () => {
    const client = new QueryClient();
    const listA = documentKeys.list("actor-a", "col-a", { page_index: 1 });
    const listB = documentKeys.list("actor-b", "col-b", { page_index: 1 });
    client.setQueryData(listA, { Data: ["a"] });
    client.setQueryData(documentKeys.collection("actor-a", "col-z"), ["a2"]);
    client.setQueryData(listB, { Data: ["b"] });

    let switchTo: (actor: string) => void = () => undefined;
    function Harness() {
      const [, setActor] = useState("actor-a");
      switchTo = (actor) => {
        authState.user = { Id: actor };
        setActor(actor);
      };
      return (
        <QueryClientProvider client={client}>
          <KnowledgeHubCacheBoundary>
            <div />
          </KnowledgeHubCacheBoundary>
        </QueryClientProvider>
      );
    }

    render(<Harness />);
    expect(client.getQueryData(listA)).toBeDefined();

    act(() => switchTo("actor-b"));

    expect(
      client.getQueryCache().findAll({ queryKey: documentKeys.actor("actor-a") }),
    ).toHaveLength(0);
    expect(client.getQueryData(listB)).toEqual({ Data: ["b"] });
  });
});
