import type { HonchoHandles } from "./client.js";

// --- Cached memory text ---
const PERSISTENT_MEMORY_HEADER = "[Persistent memory]";
const USER_PROFILE_LABEL = "User profile";
const PROJECT_SUMMARY_LABEL = "Project summary";
interface CachedMemoryParts {
  userProfile: string | null;
  projectSummary: string | null;
}

interface CachedHonchoContext {
  peerRepresentation?: string | null;
  summary?: { content?: string | null } | null;
}

const EMPTY_MEMORY: CachedMemoryParts = {
  userProfile: null,
  projectSummary: null,
};

let cachedMemory = EMPTY_MEMORY;

const buildSection = (label: string, value: string | null): string | null => {
  if (!value) {
    return null;
  }

  return `${PERSISTENT_MEMORY_HEADER}\n${label}:\n${value}`;
};

const normalizeMemoryText = (value?: string | null): string | null => {
  if (!value) {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  return trimmed;
};

export const buildCachedMemoryParts = (context: CachedHonchoContext): CachedMemoryParts => ({
  userProfile: normalizeMemoryText(context.peerRepresentation),
  projectSummary: normalizeMemoryText(context.summary?.content),
});

export const buildUserProfileText = (userProfile: string | null): string | null =>
  buildSection(USER_PROFILE_LABEL, userProfile);

export const buildProjectSummaryText = (projectSummary: string | null): string | null =>
  buildSection(PROJECT_SUMMARY_LABEL, projectSummary);

const buildCombinedMemoryText = (parts: CachedMemoryParts): string | null => {
  const sections = [
    parts.userProfile ? `${USER_PROFILE_LABEL}:\n${parts.userProfile}` : null,
    parts.projectSummary ? `${PROJECT_SUMMARY_LABEL}:\n${parts.projectSummary}` : null,
  ].filter((section): section is string => section !== null);

  if (sections.length === 0) {
    return null;
  }

  return `${PERSISTENT_MEMORY_HEADER}\n${sections.join("\n\n")}`;
};

export const buildMemoryText = (context: CachedHonchoContext): string | null =>
  buildCombinedMemoryText(buildCachedMemoryParts(context));

export const getCachedMemory = (): string | null => buildCombinedMemoryText(cachedMemory);

export const clearCachedMemory = (): void => {
  cachedMemory = EMPTY_MEMORY;
};

// --- Async save queue ---
let pendingSave: Promise<void> = Promise.resolve();

const enqueue = (fn: () => Promise<void>): Promise<void> => {
  pendingSave = pendingSave.then(fn, () => fn());
  return pendingSave;
};

export const flushPending = (): Promise<void> => pendingSave;

// --- Memory fetch ---

/**
 * Fetch both user profile and project summary from Honcho and cache them.
 * Called once at session start — project summary is frozen for the session.
 */
export const refreshMemoryCache = async (handles: HonchoHandles): Promise<void> => {
  try {
    const ctx = await handles.session.context({
      summary: true,
      peerPerspective: handles.aiPeer,
      peerTarget: handles.userPeer,
      tokens: handles.config.contextTokens,
    });

    cachedMemory = buildCachedMemoryParts(ctx);
  } catch {
    // Keep stale cache on failure rather than clearing it
  }
};

// --- Message extraction helpers ---

interface ContentBlock {
  type?: string;
  text?: string;
}

const isTextBlock = (block: ContentBlock): block is ContentBlock & { text: string } =>
  block.type === "text" && typeof block.text === "string";

const extractText = (content: unknown): string => {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
  return (content as ContentBlock[])
    .filter(isTextBlock)
    .map((block) => block.text)
    .join("\n")
    .trim();
};

interface ConversationAgentMessage {
  role?: string;
  content?: unknown;
  timestamp?: unknown;
}

export interface ConversationalMessage {
  /** Stable identity of the pi message, stored in Honcho as `metadata.pi_message_id`. */
  id: string;
  role: "user" | "assistant";
  text: string;
}

/**
 * Extract user/assistant text messages from agent_end messages.
 * Skips tool results, images, oversized blobs, and messages without a timestamp.
 *
 * A message's identity is its role plus pi's `timestamp`, which pi keeps the same
 * across compaction, forks, and resume. Messages that share a role and timestamp
 * get an occurrence suffix so neither is lost.
 */
export const extractConversationalPairs = (
  messages: ConversationAgentMessage[],
  maxMessageLength: number,
): ConversationalMessage[] => {
  const pairs: ConversationalMessage[] = [];
  const occurrences = new Map<string, number>();

  for (const msg of messages) {
    if (msg.role !== "user" && msg.role !== "assistant") {
      continue;
    }
    if (typeof msg.timestamp !== "number" || !Number.isFinite(msg.timestamp)) {
      continue;
    }

    const text = extractText(msg.content);
    if (!text || text.length > maxMessageLength) {
      continue;
    }

    const baseId = `${msg.role}:${msg.timestamp}`;
    const seen = (occurrences.get(baseId) ?? 0) + 1;
    occurrences.set(baseId, seen);
    const id = seen === 1 ? baseId : `${baseId}#${seen}`;

    pairs.push({ id, role: msg.role, text });
  }

  return pairs;
};

// --- Save + refresh pipeline ---

const PI_MESSAGE_ID = "pi_message_id";
/** Honcho accepts at most 100 messages per create call. */
const HONCHO_BATCH_LIMIT = 100;

/** Message ids from pi known to be stored, per Honcho workspace + session. */
const storedMessageIds = new Map<string, Set<string>>();

const storedIdsFor = (handles: HonchoHandles): Set<string> => {
  const key = `${handles.config.workspaceId}/${handles.sessionKey}`;
  let ids = storedMessageIds.get(key);
  if (!ids) {
    ids = new Set();
    storedMessageIds.set(key, ids);
  }
  return ids;
};

const chunk = <T>(items: T[], size: number): T[][] => {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size));
  }
  return chunks;
};

/** Ask Honcho which of these pi message ids the session already holds. */
const fetchStoredIds = async (handles: HonchoHandles, ids: string[]): Promise<string[]> => {
  const lookups = chunk(ids, HONCHO_BATCH_LIMIT).map(async (batch) => {
    const found: string[] = [];
    const page = await handles.session.messages({
      metadata: { [PI_MESSAGE_ID]: { in: batch } },
    });
    for await (const message of page) {
      const id = message.metadata?.[PI_MESSAGE_ID];
      if (typeof id === "string") {
        found.push(id);
      }
    }
    return found;
  });
  return (await Promise.all(lookups)).flat();
};

/**
 * Save conversational messages to Honcho, each pi message once.
 *
 * The agent_end event can carry the session's whole active context (oh-my-pi
 * documents it that way), so most messages were already sent on an earlier
 * turn. Each message is tagged with its pi identity; before sending, ids not
 * yet confirmed in this process are looked up in Honcho, which covers restarts,
 * resumed sessions, forks, and saves whose outcome was lost to a network error.
 * Memory is only fetched at session start — mid-session context comes
 * from the conversation history itself.
 * Enqueued so saves happen in order without racing.
 */
export const saveMessages = (
  handles: HonchoHandles,
  messages: ConversationAgentMessage[],
): Promise<void> => {
  const pairs = extractConversationalPairs(messages, handles.config.maxMessageLength);
  if (pairs.length === 0) {
    return Promise.resolve();
  }

  return enqueue(async () => {
    try {
      const stored = storedIdsFor(handles);
      const unconfirmed = pairs.filter((pair) => !stored.has(pair.id));
      if (unconfirmed.length === 0) {
        return;
      }

      for (const id of await fetchStoredIds(
        handles,
        unconfirmed.map((pair) => pair.id),
      )) {
        stored.add(id);
      }

      const unsent = unconfirmed.filter((pair) => !stored.has(pair.id));
      for (const batch of chunk(unsent, HONCHO_BATCH_LIMIT)) {
        // Sequential on purpose: batches must land in conversation order.
        // eslint-disable-next-line no-await-in-loop
        await handles.session.addMessages(
          batch.map((pair) => {
            const peer = pair.role === "user" ? handles.userPeer : handles.aiPeer;
            return peer.message(pair.text, { metadata: { [PI_MESSAGE_ID]: pair.id } });
          }),
        );
        for (const pair of batch) {
          stored.add(pair.id);
        }
      }
    } catch {
      // Non-fatal: unsaved messages stay unconfirmed and are retried on the next turn
    }
  });
};
