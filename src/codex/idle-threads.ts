import type { Thread } from "../generated/codex/v2/Thread.js";
import type { ThreadLoadedListResponse } from "../generated/codex/v2/ThreadLoadedListResponse.js";
import type { ThreadReadResponse } from "../generated/codex/v2/ThreadReadResponse.js";
import { errorMessage } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { type CodexAppServer, isCodexTransportUnavailable } from "./rpc.js";
import type { CodexService } from "./service.js";

const sweepIntervalMs = 60_000;
const idleThreadMs = 30 * 60_000;
/** Unloading a thread kills the commands it left running, so they keep it loaded for a day. */
const idleThreadWithCommandsMs = 24 * 60 * 60_000;

/**
 * Unloads the Codex threads Wirebot has stopped using.
 *
 * Codex keeps a thread loaded, with its own MCP server processes, for as long as a client is
 * subscribed to it, and it subscribes Wirebot to every thread it creates, sub-agents included.
 * Left alone, conversations and scheduled runs pile up until the machine runs out of memory.
 */
export class IdleThreadSweeper {
  readonly #rpc: Pick<CodexAppServer, "request">;
  readonly #codex: Pick<CodexService, "releaseThread" | "threadIdleMs">;
  readonly #logger: Logger;
  #timer: NodeJS.Timeout | undefined;
  #sweeping = false;
  /** Agent trees the previous sweep found idle, by session ID. */
  #idleTrees: ReadonlySet<string> = new Set();

  public constructor(
    rpc: Pick<CodexAppServer, "request">,
    codex: Pick<CodexService, "releaseThread" | "threadIdleMs">,
    logger: Logger,
  ) {
    this.#rpc = rpc;
    this.#codex = codex;
    this.#logger = logger;
  }

  public start(): void {
    this.#timer ??= setInterval(() => void this.sweep(), sweepIntervalMs);
    this.#timer.unref();
  }

  public async stop(): Promise<void> {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  public async sweep(): Promise<void> {
    if (this.#sweeping) return;
    this.#sweeping = true;
    try {
      const idleTrees = new Set<string>();
      // Agents pass work to each other, so a thread and its sub-agents are unloaded together.
      const trees = Map.groupBy(await this.loadedThreads(), (thread) => thread.sessionId);
      for (const [sessionId, threads] of trees) {
        if (!(await this.isIdle(threads))) continue;
        // A thread that is still being set up looks unused, so one sighting is not enough.
        if (this.#idleTrees.has(sessionId)) await this.unload(threads);
        else idleTrees.add(sessionId);
      }
      this.#idleTrees = idleTrees;
    } catch (error) {
      // A restarting app-server has nothing to unload.
      if (!isCodexTransportUnavailable(error)) {
        this.#logger.warn("Could not unload idle Codex threads", { error: errorMessage(error) });
      }
    } finally {
      this.#sweeping = false;
    }
  }

  private async loadedThreads(): Promise<readonly Thread[]> {
    const { data } = await this.#rpc.request<ThreadLoadedListResponse>({
      method: "thread/loaded/list",
      params: {},
    });
    const threads = await Promise.all(
      data.map(async (threadId) => {
        try {
          const { thread } = await this.#rpc.request<ThreadReadResponse>({
            method: "thread/read",
            params: { threadId },
          });
          return thread;
        } catch (error) {
          this.#logger.debug("Could not read a loaded Codex thread", {
            threadId,
            error: errorMessage(error),
          });
          return undefined;
        }
      }),
    );
    return threads.filter((thread) => thread !== undefined);
  }

  private async isIdle(threads: readonly Thread[]): Promise<boolean> {
    if (threads.some((thread) => thread.status.type === "active")) return false;
    const idleMs = Math.min(...threads.map((thread) => this.#codex.threadIdleMs(thread.id)));
    if (idleMs < idleThreadMs) return false;
    return idleMs >= idleThreadWithCommandsMs || !(await this.hasRunningCommand(threads));
  }

  private async hasRunningCommand(threads: readonly Thread[]): Promise<boolean> {
    const running = await Promise.all(
      threads.map(async ({ id: threadId }) => {
        try {
          const { data } = await this.#rpc.request<{ readonly data: readonly unknown[] }>({
            method: "thread/backgroundTerminals/list",
            params: { threadId },
          });
          return data.length > 0;
        } catch (error) {
          this.#logger.warn("Could not list the commands an idle Codex thread left running", {
            threadId,
            error: errorMessage(error),
          });
          return true;
        }
      }),
    );
    return running.includes(true);
  }

  private async unload(threads: readonly Thread[]): Promise<void> {
    this.#logger.info("Unloading idle Codex threads", { threadIds: threads.map(({ id }) => id) });
    await Promise.all(
      threads.map(async ({ id: threadId }) => {
        try {
          await this.#codex.releaseThread(threadId, idleThreadMs);
        } catch (error) {
          this.#logger.warn("Could not unload an idle Codex thread", {
            threadId,
            error: errorMessage(error),
          });
        }
      }),
    );
  }
}
