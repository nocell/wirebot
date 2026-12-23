import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { SocketModeClient } from "@slack/socket-mode";
import { WebClient } from "@slack/web-api";
import { SlackChannel } from "../src/channels/slack/channel.js";
import { markdownToMrkdwn } from "../src/channels/slack/format.js";
import {
  routeSlackMessage,
  type SlackMessageEvent,
  withAutoReplyInstructions,
} from "../src/channels/slack/message.js";
import { loadAppConfig, type SlackAutoReplyChannel } from "../src/config/env.js";
import type { InboundMessage } from "../src/core/channel.js";
import { Logger } from "../src/shared/logger.js";

afterEach(() => {
  mock.restore();
});

const bot = "UBOT";
const linear = "U0LINEAR1";
const rule: SlackAutoReplyChannel = { prompt: "Investigate the bug.", mentions: new Set([linear]) };
const channels = new Map([["C0SUPPORT", rule]]);

function event(overrides: Partial<SlackMessageEvent>): SlackMessageEvent {
  return {
    type: "message",
    channel: "C0SUPPORT",
    channel_type: "channel",
    user: "U0HUMAN1",
    text: "Lip-sync is broken",
    ts: "100.000",
    ...overrides,
  };
}

test("a new top-level message in an auto-reply channel is answered in its own thread", () => {
  expect(routeSlackMessage(event({}), bot, channels)).toEqual({
    conversationSuffix: "100.000",
    replyThreadTs: "100.000",
    addressed: false,
    autoReply: rule,
  });
  expect(routeSlackMessage(event({ subtype: "file_share" }), bot, channels)?.autoReply).toBe(rule);
  expect(routeSlackMessage(event({ thread_ts: "100.000" }), bot, channels)?.autoReply).toBe(rule);
  expect(routeSlackMessage(event({ text: `<@${bot}> check it` }), bot, channels)).toMatchObject({
    addressed: true,
    autoReply: rule,
  });
});

test("thread replies, broadcasts, other channels and bots still need a mention", () => {
  expect(routeSlackMessage(event({ ts: "101.000", thread_ts: "100.000" }), bot, channels)).toBe(
    undefined,
  );
  expect(
    routeSlackMessage(
      event({ subtype: "thread_broadcast", ts: "101.000", thread_ts: "100.000" }),
      bot,
      channels,
    ),
  ).toBe(undefined);
  expect(routeSlackMessage(event({ channel: "C0OTHER" }), bot, channels)).toBe(undefined);
  expect(routeSlackMessage(event({}), bot)).toBe(undefined);
  expect(routeSlackMessage(event({ bot_id: "B0LINEAR" }), bot, channels)).toBe(undefined);
  expect(
    routeSlackMessage(
      event({ ts: "101.000", thread_ts: "100.000", text: `<@${bot}> and now?` }),
      bot,
      channels,
    ),
  ).toEqual({ conversationSuffix: "100.000", replyThreadTs: "100.000", addressed: true });
  expect(routeSlackMessage(event({ channel_type: "im", channel: "D0DM" }), bot, channels)).toEqual({
    conversationSuffix: "main",
    replyThreadTs: undefined,
    addressed: true,
  });
});

test("auto-reply framing carries instructions, the silence rule and mention tokens", () => {
  const framed = withAutoReplyInstructions("Lip-sync is broken", rule, false, [
    `<@${linear}> (linear)`,
  ]);
  expect(framed).toContain("the author did not mention you");
  expect(framed).toContain("finish with an empty answer");
  expect(framed).toContain("Investigate the bug.");
  expect(framed).toContain(`<@${linear}> (linear)`);
  expect(framed.endsWith("\n\nLip-sync is broken")).toBe(true);

  const addressed = withAutoReplyInstructions(
    "check it",
    { prompt: undefined, mentions: new Set() },
    true,
    [],
  );
  expect(addressed).toBe("check it");
});

test("only allowlisted mentions survive Slack escaping, and never in code or broadcasts", () => {
  const allowed = new Set([linear]);
  expect(markdownToMrkdwn(`Done. <@${linear}> file it`, allowed)).toBe(
    `Done. <@${linear}> file it`,
  );
  expect(markdownToMrkdwn(`<@${linear}|Linear> file it`, allowed)).toBe(`<@${linear}> file it`);
  expect(markdownToMrkdwn("<@U0STRANGER> and <!channel>", allowed)).toBe(
    "&lt;@U0STRANGER&gt; and &lt;!channel&gt;",
  );
  expect(markdownToMrkdwn(`\`<@${linear}>\``, allowed)).toBe(`\`&lt;@${linear}&gt;\``);
  expect(markdownToMrkdwn(`<@${linear}> file it`)).toBe(`&lt;@${linear}&gt; file it`);
});

const slackEnvironment = {
  SLACK_BOT_TOKEN: "xoxb-test",
  SLACK_APP_TOKEN: "xapp-test",
  SLACK_ALLOWED_USER_IDS: "*",
};

test("SLACK_AUTO_REPLY_CHANNELS parses channel rules", () => {
  const config = loadAppConfig({
    ...slackEnvironment,
    SLACK_AUTO_REPLY_CHANNELS: JSON.stringify({
      C0SUPPORT: {
        prompt: "  Глубоко разбери проблему.\nПотом позови @Linear  ",
        mentions: [linear],
      },
      G0PRIVATE: {},
    }),
  });
  const support = config.slack?.autoReplyChannels?.get("C0SUPPORT");
  expect(support?.prompt).toBe("Глубоко разбери проблему.\nПотом позови @Linear");
  expect([...(support?.mentions ?? [])]).toEqual([linear]);
  expect(config.slack?.autoReplyChannels?.get("G0PRIVATE")).toEqual({
    prompt: undefined,
    mentions: new Set(),
  });
  expect(loadAppConfig(slackEnvironment).slack?.autoReplyChannels).toBe(undefined);
});

test("SLACK_AUTO_REPLY_CHANNELS rejects channel names, bad JSON and unknown keys", () => {
  const load = (value: string) =>
    loadAppConfig({ ...slackEnvironment, SLACK_AUTO_REPLY_CHANNELS: value });
  expect(() => load('{"#rask-support": {}}')).toThrow("Slack channel IDs look like");
  expect(() => load("{C0SUPPORT: {}}")).toThrow("must be a JSON object keyed by channel ID");
  expect(() => load('{"C0SUPPORT": {"promt": "typo"}}')).toThrow(
    "SLACK_AUTO_REPLY_CHANNELS is invalid",
  );
  expect(() => load('{"C0SUPPORT": {"mentions": ["linear"]}}')).toThrow("member IDs");
  expect(() =>
    loadAppConfig({
      TELEGRAM_BOT_TOKEN: "1".repeat(30),
      TELEGRAM_ALLOWED_USER_IDS: "1",
      SLACK_AUTO_REPLY_CHANNELS: "{}",
    }),
  ).toThrow("requires the Slack connector");
});

test("SlackChannel hands auto-reply turns to Codex framed, with bare request text and no commands", async () => {
  const apiCalls: { method: string; options: unknown }[] = [];
  spyOn(WebClient.prototype, "apiCall").mockImplementation(async (method, options) => {
    apiCalls.push({ method, options });
    return {
      ok: true,
      ts: "9.000",
      user_id: bot,
      team_id: "TEAM",
      user: { name: "linear", profile: { real_name: "Linear" } },
    };
  });
  spyOn(SocketModeClient.prototype, "start").mockImplementation(async () => {});
  const channel = new SlackChannel(
    {
      botToken: "xoxb-test",
      appToken: "xapp-test",
      allowedUserIds: new Set(["U0HUMAN1"]),
      allowAllWorkspaceMembers: false,
      adminUserIds: undefined,
      autoReplyChannels: channels,
    },
    "/tmp/unused",
    new Logger("error"),
  );
  const internal = channel as unknown as {
    handleMessageEvent(event: SlackMessageEvent): Promise<void>;
  };
  const received: InboundMessage[] = [];
  try {
    await channel.start(async (message) => {
      received.push(message);
    });
    await internal.handleMessageEvent(event({ ts: "200.000" }));
    await internal.handleMessageEvent(event({ ts: "201.000", text: "new" }));
    await internal.handleMessageEvent(event({ ts: "202.000", thread_ts: "200.000" }));
    await internal.handleMessageEvent(event({ ts: "203.000", user: "U0OUTSIDER" }));
    await internal.handleMessageEvent(event({ ts: "204.000", text: `<@${bot}> new` }));

    expect(received.map((message) => message.id)).toEqual(["200.000", "201.000", "204.000"]);
    const [bug, bareNew, addressedNew] = received;
    expect(bug?.address.key).toBe("slack:C0SUPPORT:200.000");
    expect(bug?.requestText).toBe("Lip-sync is broken");
    expect(bug?.text).toContain("Investigate the bug.");
    expect(bug?.text).toContain(`<@${linear}> (Linear)`);
    expect(bug?.text.endsWith("\n\nLip-sync is broken")).toBe(true);
    expect(bug?.command).toBe(undefined);
    expect(bareNew?.command).toBe(undefined);
    expect(bareNew?.text).toContain("the author did not mention you");
    expect(addressedNew?.command?.name).toBe("new");

    await bug?.responder.sendText(`Root cause found. <@${linear}> file it; <@U0STRANGER> <!here>`);
    const replies = apiCalls.filter((call) => call.method === "chat.postMessage");
    expect(replies.at(-1)?.options).toMatchObject({
      channel: "C0SUPPORT",
      thread_ts: "200.000",
      text: `Root cause found. <@${linear}> file it; &lt;@U0STRANGER&gt; &lt;!here&gt;`,
    });
  } finally {
    await channel.stop();
  }
});
