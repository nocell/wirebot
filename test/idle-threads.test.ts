import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IdleThreadSweeper } from "../src/codex/idle-threads.js";
import { type CodexAppServer, CodexRpcError, type NotificationListener } from "../src/codex/rpc.js";
import { CodexService } from "../src/codex/service.js";
import { silentStream } from "../src/codex/thread-session.js";
import type { MessageResponder } from "../src/core/channel.js";
import { ConversationStore } from "../src/core/conversation-store.js";
import type { ServerNotification } from "../src/generated/codex/ServerNotification.js";
import type { ThreadStatus } from "../src/generated/codex/v2/ThreadStatus.js";
import type { Turn } from "../src/generated/codex/v2/Turn.js";
import { deferred } from "../src/shared/async.js";
import { Logger } from "../src/shared/logger.js";

const minute = 60_000;
const idle: ThreadStatus = { type: "idle" };
const active: ThreadStatus = { type: "active", activeFlags: [] };

/** The parts of the app-server that decide whether a thread stays in memory. */
class FakeCodex {
  readonly #listeners: NotificationListener[] = [];
  readonly calls: { readonly method: string; readonly threadId: string | undefined }[] = [];
  readonly loaded = new Map<string, { sessionId: string; status: ThreadStatus }>();
  readonly commands = new Set<string>();
  /** How many more times `thread/resume` finds the thread still closing. */
  closing = 0;
  beforeCommandList: () => Promise<void> = async () => {};
  #threads = 0;
  #turns = 0;

  public onNotification(listener: NotificationListener): () => void {
    this.#listeners.push(listener);
    return () => {};
  }
  public onExit(): () => void {
    return () => {};
  }
  public setServerRequestHandler(): void {}

  public called(method: string): (string | undefined)[] {
    return this.calls.filter((call) => call.method === method).map((call) => call.threadId);
  }

  public async request(message: { method: string; params?: unknown }): Promise<unknown> {
    const threadId = (message.params as { threadId?: string } | undefined)?.threadId;
    this.calls.push({ method: message.method, threadId });
    switch (message.method) {
      case "thread/start": {
        const id = `thread-${++this.#threads}`;
        this.loaded.set(id, { sessionId: id, status: idle });
        return { thread: { id }, model: "gpt-6.3-astra" };
      }
      case "thread/loaded/list":
        return { data: [...this.loaded.keys()], nextCursor: null };
      case "thread/backgroundTerminals/list":
        await this.beforeCommandList();
        return { data: this.commands.has(threadId ?? "") ? [{ command: "sleep 600" }] : [] };
    }
    if (threadId === undefined) throw new Error(`Unexpected RPC: ${message.method}`);
    switch (message.method) {
      case "thread/read":
        return { thread: { id: threadId, ...this.loaded.get(threadId) } };
      case "thread/unsubscribe":
        this.loaded.delete(threadId);
        return { status: "unsubscribed" };
      case "thread/resume":
        if (this.closing > 0) {
          this.closing -= 1;
          throw new CodexRpcError(
            `thread ${threadId} is closing; retry thread/resume after the thread is closed`,
            -32_600,
          );
        }
        this.loaded.set(threadId, { sessionId: threadId, status: idle });
        return { thread: { id: threadId }, model: "gpt-6.3-astra" };
      case "turn/start": {
        if (!this.loaded.has(threadId)) throw new CodexRpcError("thread not found", -32_600);
        const turn: Turn = {
          id: `turn-${++this.#turns}`,
          rootTurnId: null,
          items: [
            {
              type: "agentMessage",
              id: "answer",
              text: `Answer from ${threadId}`,
              phase: "final_answer",
              memoryCitation: null,
              delivery: null,
              questions: null,
            },
          ],
          itemsView: "full",
          status: "completed",
          error: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        };
        setTimeout(() => this.notify({ method: "turn/completed", params: { threadId, turn } }));
        return { turn };
      }
      default:
        throw new Error(`Unexpected RPC: ${message.method}`);
    }
  }

  private notify(notification: ServerNotification): void {
    for (const listener of this.#listeners) listener(notification);
  }
}

let directory: string;
let codex: FakeCodex;
let service: CodexService;
let sweeper: IdleThreadSweeper;
let answers: string[];
let beforeTurn: () => Promise<void>;

const responder: MessageResponder = {
  createStream: () => ({
    ...silentStream,
    complete: async (text) => {
      answers.push(text);
    },
    fail: async (text) => {
      answers.push(`FAILED: ${text}`);
    },
  }),
  sendText: async () => {},
  askChoice: async () => "decline",
};

const say = (text: string) => service.runTurn("chat", "slack", text, responder);
const runSchedule = () =>
  service.runScheduledTurn({
    conversationKey: "chat",
    connector: "slack",
    prompt: "Check Sentry",
    thread: { mode: "new" },
    invocation: { automationId: "sentry" },
  });
const sweepTwice = async () => {
  await sweeper.sweep();
  await sweeper.sweep();
};
const wait = (minutes: number) => setSystemTime(new Date(Date.now() + minutes * minute));

beforeEach(async () => {
  setSystemTime(new Date("2026-12-23T00:00:00Z"));
  directory = await mkdtemp(join(tmpdir(), "wirebot-idle-threads-"));
  const logger = new Logger("error");
  codex = new FakeCodex();
  answers = [];
  beforeTurn = async () => {};
  const rpc = codex as unknown as CodexAppServer;
  service = new CodexService(
    rpc,
    new ConversationStore(join(directory, "conversations.json"), logger),
    directory,
    directory,
    directory,
    logger,
    undefined,
    undefined,
    {
      autoRouting: async () => {
        await beforeTurn();
        return {};
      },
    },
  );
  sweeper = new IdleThreadSweeper(rpc, service, logger);
});

afterEach(async () => {
  setSystemTime();
  await rm(directory, { recursive: true, force: true });
});

test("a finished scheduled run is unloaded together with its sub-agents", async () => {
  await say("Hello");
  const { threadId } = await runSchedule();
  codex.loaded.set("helper", { sessionId: threadId, status: active });
  // A command the run left behind has nobody to come back to it.
  codex.commands.add(threadId);
  await sweepTwice();
  expect(codex.called("thread/unsubscribe")).toEqual([]);

  codex.loaded.set("helper", { sessionId: threadId, status: idle });
  await sweepTwice();
  expect(codex.called("thread/unsubscribe")).toEqual([threadId, "helper"]);
  expect([...codex.loaded.keys()]).toEqual(["thread-1"]);
});

test("a conversation is unloaded after 30 idle minutes and its next message resumes it", async () => {
  await say("Hello");
  wait(29);
  await sweepTwice();
  expect(codex.called("thread/unsubscribe")).toEqual([]);

  wait(1);
  await sweepTwice();
  expect(codex.called("thread/unsubscribe")).toEqual(["thread-1"]);

  codex.closing = 2;
  await say("Are you still there?");
  expect(codex.called("thread/resume")).toEqual(["thread-1", "thread-1", "thread-1"]);
  expect(codex.called("thread/start")).toHaveLength(1);
  expect(answers).toEqual(["Answer from thread-1", "Answer from thread-1"]);
});

test("a command left running keeps its conversation loaded for a day", async () => {
  await say("Start the benchmark in the background");
  codex.commands.add("thread-1");
  wait(23 * 60);
  await sweepTwice();
  expect(codex.called("thread/unsubscribe")).toEqual([]);

  wait(60);
  await sweepTwice();
  expect(codex.called("thread/unsubscribe")).toEqual(["thread-1"]);
});

test("a message that arrives during a sweep keeps its thread", async () => {
  await say("Hello");
  wait(30);
  await sweeper.sweep();
  const checking = deferred<void>();
  const checked = deferred<void>();
  codex.beforeCommandList = async () => {
    checking.resolve();
    await checked.promise;
  };
  const routing = deferred<void>();
  const routed = deferred<void>();
  beforeTurn = async () => {
    routing.resolve();
    await routed.promise;
  };
  const sweep = sweeper.sweep();
  await checking.promise;
  const message = say("One more thing");
  await routing.promise;
  checked.resolve();
  await sweep;
  expect(codex.called("thread/unsubscribe")).toEqual([]);

  routed.resolve();
  await message;
  expect(answers).toEqual(["Answer from thread-1", "Answer from thread-1"]);
});

test("continuing a finished run while it is being unloaded keeps its thread", async () => {
  const { threadId } = await runSchedule();
  await sweeper.sweep();
  codex.closing = 1;
  const continued = service.activateConversationThread("chat", "slack", threadId);
  await Bun.sleep(10);
  await Promise.all([continued, sweeper.sweep()]);
  expect(codex.called("thread/unsubscribe")).toEqual([]);

  await say("Tell me more");
  expect(answers).toEqual([`Answer from ${threadId}`]);
});

test("a thread nobody has claimed yet survives its first sweep", async () => {
  codex.loaded.set("classifier", { sessionId: "classifier", status: idle });
  await sweeper.sweep();
  expect(codex.called("thread/unsubscribe")).toEqual([]);
  await sweeper.sweep();
  expect(codex.called("thread/unsubscribe")).toEqual(["classifier"]);
});
