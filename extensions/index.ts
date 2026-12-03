import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { bootstrap, clearHandles, getHandles } from "./client.js";
import { registerCommands } from "./commands.js";
import { resolveConfig } from "./config.js";
import {
  clearCachedMemory,
  flushPending,
  getCachedMemory,
  refreshMemoryCache,
  saveMessages,
} from "./memory.js";
import { registerTools } from "./tools.js";

interface StatusContext {
  ui: {
    setStatus: (id: string, text: string) => void;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    theme: any;
  };
}

const setStatus = (
  ctx: StatusContext,
  state: "off" | "connected" | "syncing" | "offline" | "error",
): void => {
  const { theme } = ctx.ui;
  const labels: Record<string, string> = {
    off: theme.fg("dim", "🧠 Honcho off"),
    connected: theme.fg("success", "🧠 Connected"),
    syncing: theme.fg("warning", "🧠 Syncing"),
    offline: theme.fg("dim", "🧠 Offline"),
    error: theme.fg("error", "🧠 Error"),
  };
  ctx.ui.setStatus("honcho", labels[state]);
};

export default function honcho(pi: ExtensionAPI): void {
  let initializing: Promise<void> | null = null;
  // True once this session's memory has been fetched with a prompt as the search query.
  let queriedThisSession = false;

  // --- Register tools & commands (always, so they can show helpful errors if not connected) ---
  registerTools(pi);
  registerCommands(pi);

  /**
   * Non-blocking bootstrap: kicks off Honcho initialization in the background.
   * Sets status on completion. Never throws.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const backgroundInit = (ctx: { ui: any; cwd: string }): void => {
    initializing = (async () => {
      try {
        const config = await resolveConfig();
        if (!config.enabled || !config.apiKey) {
          setStatus(ctx, "off");
          return;
        }

        const handles = await bootstrap(pi, config, ctx.cwd);
        setStatus(ctx, "connected");

        // Prefetch memory context
        await refreshMemoryCache(handles);
      } catch {
        setStatus(ctx, "offline");
      } finally {
        initializing = null;
      }
    })();
  };

  // --- Lifecycle events ---

  pi.on("session_start", (_event, ctx) => {
    clearHandles();
    queriedThisSession = false;
    clearCachedMemory();
    backgroundInit(ctx);
  });

  pi.on("session_switch", async (_event, ctx) => {
    await flushPending();
    clearHandles();
    queriedThisSession = false;
    clearCachedMemory();
    backgroundInit(ctx);
  });

  pi.on("session_fork", async (_event, ctx) => {
    await flushPending();
    clearHandles();
    queriedThisSession = false;
    clearCachedMemory();
    backgroundInit(ctx);
  });

  // --- Prompt path: inject cached memory into system prompt (0ms network) ---

  pi.on("before_agent_start", async (event) => {
    // Wait for initial bootstrap if it's still running on the very first prompt
    if (initializing) {
      await initializing;
    }

    /*
     * Query-driven retrieval: refetch once, with the session's first prompt as the
     * search query, so the representation is selected for what the session is about.
     * Later prompts reuse the cache, which keeps the system prompt stable.
     */
    const handles = getHandles();
    if (handles && handles.config.searchTopK !== undefined && !queriedThisSession) {
      queriedThisSession = true;
      await refreshMemoryCache(handles, event.prompt);
    }

    const memoryText = getCachedMemory();
    if (!memoryText) {
      return;
    }

    return {
      systemPrompt: `${event.systemPrompt}\n\n${memoryText}`,
    };
  });

  // --- Post-response: save messages + refresh cache ---

  pi.on("agent_end", async (event, ctx) => {
    const handles = getHandles();
    if (!handles) {
      return;
    }

    setStatus(ctx, "syncing");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-type-assertion
    saveMessages(handles, event.messages as any[])
      .then(() => setStatus(ctx, "connected"))
      .catch(() => setStatus(ctx, "offline"));
  });

  // --- Flush on lifecycle edges ---

  pi.on("session_before_compact", async () => {
    await flushPending();
  });

  pi.on("session_before_switch", async () => {
    await flushPending();
  });

  pi.on("session_before_fork", async () => {
    await flushPending();
  });

  pi.on("session_shutdown", async () => {
    await flushPending();
  });
}
