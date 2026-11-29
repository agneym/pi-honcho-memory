import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HonchoHandles } from "../extensions/client.ts";
import {
  buildMemoryText,
  buildProjectSummaryText,
  buildUserProfileText,
  extractConversationalPairs,
} from "../extensions/memory.ts";

describe("extractConversationalPairs", () => {
  it("keeps user and assistant text messages in order", () => {
    const pairs = extractConversationalPairs(
      [
        { role: "system", content: "ignore me", timestamp: 1 },
        { role: "user", content: "Hello", timestamp: 2 },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Hi" },
            { type: "image", text: "ignored" },
            { type: "text", text: "How can I help?" },
          ],
          timestamp: 3,
        },
        { role: "tool", content: "ignore me too", timestamp: 4 },
      ],
      8000,
    );

    expect(pairs).toEqual([
      { id: "user:2", role: "user", text: "Hello" },
      { id: "assistant:3", role: "assistant", text: "Hi\nHow can I help?" },
    ]);
  });

  it("skips empty and oversized messages", () => {
    const pairs = extractConversationalPairs(
      [
        { role: "user", content: [], timestamp: 1 },
        { role: "assistant", content: "x".repeat(8001), timestamp: 2 },
        { role: "assistant", content: "kept", timestamp: 3 },
      ],
      8000,
    );

    expect(pairs).toEqual([{ id: "assistant:3", role: "assistant", text: "kept" }]);
  });

  it("keeps messages that share a role and timestamp distinct", () => {
    const pairs = extractConversationalPairs(
      [
        { role: "user", content: "first", timestamp: 5 },
        { role: "user", content: "second", timestamp: 5 },
      ],
      8000,
    );

    expect(pairs.map((pair) => pair.id)).toEqual(["user:5", "user:5#2"]);
  });
});

// --- saveMessages against an in-memory Honcho session ---

interface StoredMessage {
  peerId: string;
  content: string;
  metadata: Record<string, unknown>;
}

type AddFailure = "before-write" | "after-write";

const createHonchoSession = (sessionKey = "cwd_test") => {
  const stored: StoredMessage[] = [];
  const addFailures: AddFailure[] = [];

  const peer = (peerId: string) => ({
    message: (content: string, options?: { metadata?: Record<string, unknown> }) => ({
      peerId,
      content,
      metadata: options?.metadata ?? {},
    }),
  });

  const session = {
    addMessages: vi.fn(async (messages: StoredMessage[]) => {
      if (messages.length > 100) {
        throw new Error("422: at most 100 messages per call");
      }
      const failure = addFailures.shift();
      if (failure === "before-write") {
        throw new Error("connection refused");
      }
      stored.push(...messages);
      if (failure === "after-write") {
        throw new Error("response lost");
      }
      return messages;
    }),
    messages: vi.fn(async (filters: { metadata: { pi_message_id: { in: string[] } } }) => {
      const wanted = new Set(filters.metadata.pi_message_id.in);
      const matches = stored.filter((message) =>
        wanted.has(String(message.metadata.pi_message_id)),
      );
      return {
        async *[Symbol.asyncIterator]() {
          yield* matches;
        },
      };
    }),
  };

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const handles = {
    userPeer: peer("user"),
    aiPeer: peer("pi"),
    session,
    sessionKey,
    config: { workspaceId: "ws", maxMessageLength: 8000 },
  } as unknown as HonchoHandles;

  return {
    handles,
    session,
    stored,
    failNextAdd: (failure: AddFailure) => addFailures.push(failure),
    texts: () => stored.map((message) => `${message.peerId}: ${message.content}`),
  };
};

const user = (text: string, timestamp: number) => ({ role: "user", content: text, timestamp });
const assistant = (text: string, timestamp: number) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  timestamp,
});
const toolResult = (timestamp: number) => ({
  role: "toolResult",
  content: [{ type: "text", text: "tool output" }],
  timestamp,
});

/** A fresh copy of the module, as after an omp restart: no in-memory state survives. */
const loadMemory = async () => {
  vi.resetModules();
  return import("../extensions/memory.ts");
};

let memory = await loadMemory();

describe("saveMessages", () => {
  beforeEach(async () => {
    memory = await loadMemory();
  });

  const save = async (handles: HonchoHandles, messages: object[]) => {
    await memory.saveMessages(handles, messages);
    await memory.flushPending();
  };

  it("sends only the new pair on consecutive turns", async () => {
    const honcho = createHonchoSession();
    const turn1 = [user("hello", 1000), toolResult(1001), assistant("hi", 1002)];
    const turn2 = [...turn1, user("next", 2000), assistant("sure", 2001)];

    await save(honcho.handles, turn1);
    await save(honcho.handles, turn2);

    expect(honcho.texts()).toEqual(["user: hello", "pi: hi", "user: next", "pi: sure"]);
    expect(honcho.session.addMessages).toHaveBeenCalledTimes(2);
    expect(honcho.stored.map((message) => message.metadata.pi_message_id)).toEqual([
      "user:1000",
      "assistant:1002",
      "user:2000",
      "assistant:2001",
    ]);
  });

  it("stores a turn once when agent_end fires twice for it", async () => {
    const honcho = createHonchoSession();
    const context = [user("hello", 1000), assistant("hi", 1001)];

    // Second notification arrives before the first save finished.
    void memory.saveMessages(honcho.handles, context);
    void memory.saveMessages(honcho.handles, [...context]);
    await memory.flushPending();

    expect(honcho.texts()).toEqual(["user: hello", "pi: hi"]);
  });

  it("does not resend kept messages after compaction rewrites the context", async () => {
    const honcho = createHonchoSession();
    const history = [
      user("one", 1000),
      assistant("one done", 1001),
      user("two", 2000),
      assistant("two done", 2001),
    ];
    await save(honcho.handles, history);

    const compacted = [
      { role: "compactionSummary", summary: "earlier work", timestamp: 2500 },
      user("two", 2000),
      assistant("two done", 2001),
      user("three", 3000),
      assistant("three done", 3001),
    ];
    await save(honcho.handles, compacted);

    expect(honcho.texts()).toEqual([
      "user: one",
      "pi: one done",
      "user: two",
      "pi: two done",
      "user: three",
      "pi: three done",
    ]);
  });

  it("does not resend history after a restart and resume", async () => {
    const honcho = createHonchoSession();
    const before = [user("hello", 1000), assistant("hi", 1001)];
    await save(honcho.handles, before);

    memory = await loadMemory();
    await save(honcho.handles, [...before, user("after restart", 5000), assistant("ok", 5001)]);

    expect(honcho.texts()).toEqual(["user: hello", "pi: hi", "user: after restart", "pi: ok"]);
  });

  it("saves repeated identical text each time it is said", async () => {
    const honcho = createHonchoSession();
    const turn1 = [user("push", 1000), assistant("pushed", 1001)];
    const turn2 = [...turn1, user("push", 2000), assistant("pushed", 2001)];

    await save(honcho.handles, turn1);
    await save(honcho.handles, turn2);

    expect(honcho.texts()).toEqual(["user: push", "pi: pushed", "user: push", "pi: pushed"]);
  });

  it("retries a failed save on the next turn", async () => {
    const honcho = createHonchoSession();
    const turn1 = [user("hello", 1000), assistant("hi", 1001)];
    const turn2 = [...turn1, user("next", 2000), assistant("sure", 2001)];

    honcho.failNextAdd("before-write");
    await save(honcho.handles, turn1);
    expect(honcho.stored).toHaveLength(0);

    await save(honcho.handles, turn2);
    expect(honcho.texts()).toEqual(["user: hello", "pi: hi", "user: next", "pi: sure"]);
  });

  it("does not resend a save whose response was lost", async () => {
    const honcho = createHonchoSession();
    const turn1 = [user("hello", 1000), assistant("hi", 1001)];
    const turn2 = [...turn1, user("next", 2000), assistant("sure", 2001)];

    honcho.failNextAdd("after-write");
    await save(honcho.handles, turn1);
    await save(honcho.handles, turn2);

    expect(honcho.texts()).toEqual(["user: hello", "pi: hi", "user: next", "pi: sure"]);
  });

  it("tracks each Honcho session separately", async () => {
    const first = createHonchoSession("cwd_first");
    const second = createHonchoSession("cwd_second");
    const context = [user("hello", 1000), assistant("hi", 1001)];

    await save(first.handles, context);
    await save(second.handles, context);

    expect(first.texts()).toEqual(["user: hello", "pi: hi"]);
    expect(second.texts()).toEqual(["user: hello", "pi: hi"]);
  });

  it("splits a long backlog into batches Honcho accepts", async () => {
    const honcho = createHonchoSession();
    const backlog = Array.from({ length: 150 }, (_, index) => user(`message ${index}`, index + 1));

    await save(honcho.handles, backlog);

    expect(honcho.stored).toHaveLength(150);
    expect(honcho.stored[149].content).toBe("message 149");
  });
});

describe("buildMemoryText", () => {
  it("formats user profile and project summary for prompt injection", () => {
    const memoryText = buildMemoryText({
      peerRepresentation: "Prefers pnpm.",
      summary: { content: "Working on the Honcho extension." },
    });

    expect(memoryText).toBe(
      "[Persistent memory]\nUser profile:\nPrefers pnpm.\n\nProject summary:\nWorking on the Honcho extension.",
    );
  });

  it("returns null when there is no memory to inject", () => {
    expect(buildMemoryText({})).toBeNull();
  });
});

describe("split memory sections", () => {
  it("builds separate text blocks for stable user profile and project summary", () => {
    expect(buildUserProfileText("Prefers pnpm.")).toBe(
      "[Persistent memory]\nUser profile:\nPrefers pnpm.",
    );
    expect(buildProjectSummaryText("Working on the Honcho extension.")).toBe(
      "[Persistent memory]\nProject summary:\nWorking on the Honcho extension.",
    );
  });

  it("returns null for empty section values", () => {
    expect(buildUserProfileText(null)).toBeNull();
    expect(buildProjectSummaryText("")).toBeNull();
  });
});
