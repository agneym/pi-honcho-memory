import { describe, expect, it, vi } from "vitest";
import type { HonchoHandles } from "../extensions/client.ts";
import {
  normalizeDistance,
  normalizeMemoryPerspective,
  normalizeOptionalFlag,
  normalizeRetrievalCount,
} from "../extensions/config.ts";
import {
  buildMemoryText,
  buildRepresentationOptions,
  getCachedMemory,
  getObserverPeer,
  refreshMemoryCache,
} from "../extensions/memory.ts";

describe("retrieval config helpers", () => {
  it("clamps retrieval counts to Honcho's 1-100 range", () => {
    expect(normalizeRetrievalCount(40)).toBe(40);
    expect(normalizeRetrievalCount("40")).toBe(40);
    expect(normalizeRetrievalCount(500)).toBe(100);
    expect(normalizeRetrievalCount(0)).toBe(1);
    expect(normalizeRetrievalCount(undefined)).toBeUndefined();
    expect(normalizeRetrievalCount("many")).toBeUndefined();
  });

  it("clamps the distance cutoff and keeps flags tri-state", () => {
    expect(normalizeDistance(3)).toBe(1);
    expect(normalizeDistance("0.4")).toBe(0.4);
    expect(normalizeDistance(undefined)).toBeUndefined();
    expect(normalizeOptionalFlag(false)).toBe(false);
    expect(normalizeOptionalFlag("false")).toBe(false);
    expect(normalizeOptionalFlag("yes")).toBe(true);
    expect(normalizeOptionalFlag(undefined)).toBeUndefined();
  });

  it("defaults the perspective to the ai peer", () => {
    expect(normalizeMemoryPerspective(undefined)).toBe("ai");
    expect(normalizeMemoryPerspective("bogus")).toBe("ai");
    expect(normalizeMemoryPerspective("user")).toBe("user");
  });
});

const createHandles = (config: Record<string, unknown>) => {
  const context = vi.fn(async (_options: Record<string, unknown>) => ({
    peerRepresentation: "Runs a homelab.",
    peerCard: ["IDENTITY: Name: Test User", "INSTRUCTION: Ask before pushing"],
    summary: { content: "Working on the extension." },
  }));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const handles = {
    userPeer: { id: "user" },
    aiPeer: { id: "pi" },
    session: { context },
    config: { contextTokens: 1200, memoryPerspective: "ai", ...config },
  } as unknown as HonchoHandles;
  return { handles, context };
};

describe("refreshMemoryCache", () => {
  it("keeps the original request when nothing new is configured", async () => {
    const { handles, context } = createHandles({});
    await refreshMemoryCache(handles);
    expect(context).toHaveBeenCalledWith({
      summary: true,
      peerPerspective: handles.aiPeer,
      peerTarget: handles.userPeer,
      tokens: 1200,
    });
  });

  it("reads the user's own representation with the user perspective", async () => {
    const { handles, context } = createHandles({ memoryPerspective: "user" });
    expect(getObserverPeer(handles)).toBe(handles.userPeer);
    await refreshMemoryCache(handles);
    expect(context).toHaveBeenCalledWith(
      expect.objectContaining({ peerPerspective: handles.userPeer, peerTarget: handles.userPeer }),
    );
  });

  it("sends the prompt and the retrieval knobs as representation options", async () => {
    const { handles, context } = createHandles({
      memoryPerspective: "user",
      searchTopK: 40,
      maxConclusions: 40,
      includeMostFrequent: false,
    });
    await refreshMemoryCache(handles, "  fix the sleep issue  ");
    expect(context).toHaveBeenCalledWith(
      expect.objectContaining({
        representationOptions: {
          searchQuery: "fix the sleep issue",
          searchTopK: 40,
          maxConclusions: 40,
          includeMostFrequent: false,
        },
      }),
    );
  });

  it("omits representation options for a blank prompt", async () => {
    const { handles, context } = createHandles({ searchTopK: 40 });
    await refreshMemoryCache(handles, "   ");
    expect(context.mock.calls[0]?.[0]).not.toHaveProperty("representationOptions");
  });

  it("injects the peer card ahead of the profile", async () => {
    const { handles } = createHandles({ memoryPerspective: "user" });
    await refreshMemoryCache(handles);
    expect(getCachedMemory()).toBe(
      "[Persistent memory]\nUser card:\nIDENTITY: Name: Test User\nINSTRUCTION: Ask before pushing\n\n" +
        "User profile:\nRuns a homelab.\n\nProject summary:\nWorking on the extension.",
    );
  });
});

describe("buildRepresentationOptions", () => {
  it("leaves unset knobs out", () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const config = { searchTopK: 10 } as unknown as HonchoHandles["config"];
    expect(buildRepresentationOptions(config, "q")).toEqual({ searchQuery: "q", searchTopK: 10 });
  });

  it("does not change text built without a card", () => {
    expect(buildMemoryText({ peerRepresentation: "x" })).toBe(
      "[Persistent memory]\nUser profile:\nx",
    );
  });
});
