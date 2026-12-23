import { resolve } from "node:path";
import { z } from "zod";
import type { LogLevel } from "../shared/logger.js";
import { jwtPayload } from "../shared/text.js";

const envSchema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(20).optional(),
  TELEGRAM_ALLOWED_USER_IDS: z.string().min(1).optional(),
  TELEGRAM_API_BASE: z.url().default("https://api.telegram.org"),
  TELEGRAM_POLL_TIMEOUT: z.coerce.number().int().min(1).max(50).default(30),
  SLACK_BOT_TOKEN: z.string().startsWith("xoxb-").optional(),
  SLACK_APP_TOKEN: z.string().startsWith("xapp-").optional(),
  SLACK_ALLOWED_USER_IDS: z.string().min(1).optional(),
  SLACK_ADMIN_USER_IDS: z.string().min(1).optional(),
  SLACK_AUTO_REPLY_CHANNELS: z.string().min(1).optional(),
  DISCORD_BOT_TOKEN: z.string().min(20).optional(),
  DISCORD_ALLOWED_USER_IDS: z.string().min(1).optional(),
  DISCORD_ADMIN_USER_IDS: z.string().min(1).optional(),
  PUBLIC_URL: z
    .url()
    .refine((value) => new URL(value).protocol === "https:", "PUBLIC_URL must use HTTPS")
    .optional(),
  WIREBOT_TUNNEL: z.enum(["auto", "off"]).default("auto"),
  WIREBOT_CONTAINER: z.enum(["0", "1"]).default("0"),
  WIREBOT_DATA_DIR: z.string().min(1).default(".wirebot"),
  WIREBOT_TOOLCHAINS_DIR: z.string().min(1).optional(),
  WIREBOT_ASSETS_DIR: z.string().min(1).optional(),
  CODEX_WORKSPACE: z.string().min(1).default(".wirebot/workspace"),
  CODEX_API_KEY: z.string().min(1).optional(),
  CODEX_CHATGPT_TOKEN: z.string().min(1).optional(),
  CODEX_CHATGPT_ACCOUNT_ID: z.string().min(1).optional(),
  HOST: z.string().min(1).default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65_535).default(8787),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  /**
   * Optional Slack token handed to Codex (as this same variable) so it can read
   * Slack history on request. Unlike SLACK_BOT_TOKEN it is deliberately NOT
   * bridge-only; it may be the bot token itself or a separate read-only app's.
   */
  WIREBOT_CODEX_SLACK_TOKEN: z.string().startsWith("xox").optional(),
});

/**
 * Bridge-owned variables (credentials and channel wiring) that must never
 * reach Codex/npm/cloudflared subprocess environments. Kept next to the
 * schema so a new secret variable is scrubbed in the same edit that adds it;
 * `externalProcessEnvironment` in shared/environment.ts consumes this set.
 */
export const bridgeOnlyEnvironmentKeys: ReadonlySet<keyof z.infer<typeof envSchema>> = new Set([
  "CODEX_API_KEY",
  "CODEX_CHATGPT_ACCOUNT_ID",
  "CODEX_CHATGPT_TOKEN",
  "DISCORD_ADMIN_USER_IDS",
  "DISCORD_ALLOWED_USER_IDS",
  "DISCORD_BOT_TOKEN",
  "PUBLIC_URL",
  "SLACK_ADMIN_USER_IDS",
  "SLACK_ALLOWED_USER_IDS",
  "SLACK_APP_TOKEN",
  "SLACK_AUTO_REPLY_CHANNELS",
  "SLACK_BOT_TOKEN",
  "TELEGRAM_ALLOWED_USER_IDS",
  "TELEGRAM_API_BASE",
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_POLL_TIMEOUT",
] as const);

export interface ChatgptAuthConfig {
  readonly accessToken: string;
  readonly accountId: string;
}

export interface SlackConfig {
  readonly botToken: string;
  readonly appToken: string;
  /** Empty when {@link allowAllWorkspaceMembers} is on. */
  readonly allowedUserIds: ReadonlySet<string>;
  /** `SLACK_ALLOWED_USER_IDS=*`: every regular member of the workspace. */
  readonly allowAllWorkspaceMembers: boolean;
  /** When set, instance-wide commands (config, login, restart…) are limited to these users. */
  readonly adminUserIds: ReadonlySet<string> | undefined;
  /** Channel ID → rule for channels where every new top-level message is answered in its thread. */
  readonly autoReplyChannels?: ReadonlyMap<string, SlackAutoReplyChannel>;
}

export interface SlackAutoReplyChannel {
  /** Operator instructions added to each automatically answered message. */
  readonly prompt: string | undefined;
  /** Members the bot may mention in replies in this channel, as `<@ID>`. */
  readonly mentions: ReadonlySet<string>;
}

export interface TelegramConfig {
  readonly botToken: string;
  readonly allowedUserIds: ReadonlySet<number>;
}

export interface DiscordConfig {
  readonly botToken: string;
  readonly allowedUserIds: ReadonlySet<string>;
  /** When set, instance-wide commands (config, login, restart…) are limited to these users. */
  readonly adminUserIds: ReadonlySet<string> | undefined;
}

export interface AppConfig {
  readonly telegram: TelegramConfig | undefined;
  readonly telegramApiBase: string;
  readonly telegramPollTimeout: number;
  readonly slack: SlackConfig | undefined;
  readonly discord: DiscordConfig | undefined;
  readonly publicUrl: string | undefined;
  readonly tunnelMode: "auto" | "off";
  readonly container: boolean;
  readonly dataDirectory: string;
  readonly toolchainsDirectory: string | undefined;
  readonly assetsDirectory: string | undefined;
  readonly workspace: string;
  readonly codexApiKey: string | undefined;
  readonly codexChatgptAuth: ChatgptAuthConfig | undefined;
  readonly host: string;
  readonly port: number;
  readonly logLevel: LogLevel;
  /** Codex received WIREBOT_CODEX_SLACK_TOKEN and may read Slack history. */
  readonly codexSlackAccess: boolean;
}

export function loadAppConfig(environment: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.parse(environment);
  const telegram = telegramConfigFromParsed(parsed);
  const slack = slackConfigFromParsed(parsed);
  const discord = discordConfigFromParsed(parsed);
  if (telegram === undefined && slack === undefined && discord === undefined) {
    throw new Error(
      "Configure at least one connector: Telegram (TELEGRAM_BOT_TOKEN + TELEGRAM_ALLOWED_USER_IDS), Slack (SLACK_BOT_TOKEN + SLACK_APP_TOKEN + SLACK_ALLOWED_USER_IDS), or Discord (DISCORD_BOT_TOKEN + DISCORD_ALLOWED_USER_IDS)",
    );
  }
  const codexChatgptAuth = resolveChatgptAuth(parsed);
  if (parsed.CODEX_API_KEY !== undefined && codexChatgptAuth !== undefined) {
    throw new Error("CODEX_API_KEY and CODEX_CHATGPT_TOKEN are mutually exclusive; set only one");
  }

  return {
    telegram,
    telegramApiBase: parsed.TELEGRAM_API_BASE.replace(/\/$/, ""),
    telegramPollTimeout: parsed.TELEGRAM_POLL_TIMEOUT,
    slack,
    discord,
    publicUrl: parsed.PUBLIC_URL?.replace(/\/$/, ""),
    tunnelMode: parsed.WIREBOT_TUNNEL,
    container: parsed.WIREBOT_CONTAINER === "1",
    dataDirectory: resolve(parsed.WIREBOT_DATA_DIR),
    toolchainsDirectory:
      parsed.WIREBOT_TOOLCHAINS_DIR === undefined
        ? undefined
        : resolve(parsed.WIREBOT_TOOLCHAINS_DIR),
    assetsDirectory:
      parsed.WIREBOT_ASSETS_DIR === undefined ? undefined : resolve(parsed.WIREBOT_ASSETS_DIR),
    workspace: resolve(parsed.CODEX_WORKSPACE),
    codexApiKey: parsed.CODEX_API_KEY,
    codexChatgptAuth,
    host: parsed.HOST,
    port: parsed.PORT,
    logLevel: parsed.LOG_LEVEL,
    codexSlackAccess: parsed.WIREBOT_CODEX_SLACK_TOKEN !== undefined,
  };
}

function resolveChatgptAuth(parsed: z.infer<typeof envSchema>): ChatgptAuthConfig | undefined {
  if (parsed.CODEX_CHATGPT_TOKEN === undefined) {
    if (parsed.CODEX_CHATGPT_ACCOUNT_ID !== undefined) {
      throw new Error("CODEX_CHATGPT_ACCOUNT_ID is set but CODEX_CHATGPT_TOKEN is not");
    }
    return undefined;
  }
  const accountId =
    parsed.CODEX_CHATGPT_ACCOUNT_ID ?? chatgptAccountIdFromToken(parsed.CODEX_CHATGPT_TOKEN);
  if (accountId === undefined) {
    throw new Error(
      "CODEX_CHATGPT_TOKEN carries no chatgpt_account_id claim; set CODEX_CHATGPT_ACCOUNT_ID as well",
    );
  }
  return { accessToken: parsed.CODEX_CHATGPT_TOKEN, accountId };
}

function chatgptAccountIdFromToken(accessToken: string): string | undefined {
  const claims = z
    .object({
      "https://api.openai.com/auth": z.object({ chatgpt_account_id: z.string().min(1) }).loose(),
    })
    .loose()
    .safeParse(jwtPayload(accessToken));
  return claims.success ? claims.data["https://api.openai.com/auth"].chatgpt_account_id : undefined;
}

function telegramConfigFromParsed(parsed: z.infer<typeof envSchema>): TelegramConfig | undefined {
  const fields = [parsed.TELEGRAM_BOT_TOKEN, parsed.TELEGRAM_ALLOWED_USER_IDS];
  if (fields.every((field) => field === undefined)) return undefined;
  if (fields.some((field) => field === undefined)) {
    throw new Error(
      "The Telegram connector needs TELEGRAM_BOT_TOKEN and TELEGRAM_ALLOWED_USER_IDS set together",
    );
  }
  const allowedUserIds = new Set(
    (parsed.TELEGRAM_ALLOWED_USER_IDS ?? "")
      .split(",")
      .map((part) => z.coerce.number().int().positive().safe().parse(part.trim())),
  );
  return { botToken: parsed.TELEGRAM_BOT_TOKEN ?? "", allowedUserIds };
}

function slackConfigFromParsed(parsed: z.infer<typeof envSchema>): SlackConfig | undefined {
  const fields = [parsed.SLACK_BOT_TOKEN, parsed.SLACK_APP_TOKEN, parsed.SLACK_ALLOWED_USER_IDS];
  if (fields.every((field) => field === undefined)) {
    if (parsed.SLACK_ADMIN_USER_IDS !== undefined) {
      throw new Error("SLACK_ADMIN_USER_IDS requires the Slack connector to be configured");
    }
    if (parsed.SLACK_AUTO_REPLY_CHANNELS !== undefined) {
      throw new Error("SLACK_AUTO_REPLY_CHANNELS requires the Slack connector to be configured");
    }
    return undefined;
  }
  if (fields.some((field) => field === undefined)) {
    throw new Error(
      "The Slack connector needs SLACK_BOT_TOKEN, SLACK_APP_TOKEN, and SLACK_ALLOWED_USER_IDS set together",
    );
  }
  const adminUserIds =
    parsed.SLACK_ADMIN_USER_IDS === undefined
      ? undefined
      : parseSlackUserIds(parsed.SLACK_ADMIN_USER_IDS);
  const autoReplyChannels =
    parsed.SLACK_AUTO_REPLY_CHANNELS === undefined
      ? undefined
      : parseSlackAutoReplyChannels(parsed.SLACK_AUTO_REPLY_CHANNELS);
  const shared = {
    botToken: parsed.SLACK_BOT_TOKEN ?? "",
    appToken: parsed.SLACK_APP_TOKEN ?? "",
    adminUserIds,
    ...(autoReplyChannels === undefined ? {} : { autoReplyChannels }),
  };
  if ((parsed.SLACK_ALLOWED_USER_IDS ?? "").trim() === "*") {
    return { ...shared, allowedUserIds: new Set(), allowAllWorkspaceMembers: true };
  }
  return {
    ...shared,
    allowedUserIds: parseSlackUserIds(parsed.SLACK_ALLOWED_USER_IDS ?? ""),
    allowAllWorkspaceMembers: false,
  };
}

const slackAutoReplyChannelsSchema = z.record(
  z.string(),
  z.strictObject({
    prompt: z.string().trim().min(1).optional(),
    mentions: z
      .array(
        z
          .string()
          .regex(/^[UWB][A-Z0-9]{2,}$/u, "Slack member IDs to mention look like U0123ABCDEF"),
      )
      .default([]),
  }),
);

/**
 * `SLACK_AUTO_REPLY_CHANNELS` is a JSON object keyed by channel ID, for example
 * `{"C0123ABCDEF": {"prompt": "Triage the report", "mentions": ["U0456GHIJKL"]}}`.
 */
function parseSlackAutoReplyChannels(raw: string): ReadonlyMap<string, SlackAutoReplyChannel> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `SLACK_AUTO_REPLY_CHANNELS must be a JSON object keyed by channel ID: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const parsed = slackAutoReplyChannelsSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`SLACK_AUTO_REPLY_CHANNELS is invalid: ${z.prettifyError(parsed.error)}`);
  }
  for (const channel of Object.keys(parsed.data)) {
    if (!/^[CG][A-Z0-9]{2,}$/u.test(channel)) {
      throw new Error(
        `SLACK_AUTO_REPLY_CHANNELS is keyed by channel ID, not ${JSON.stringify(channel)}: Slack channel IDs look like C0123ABCDEF (channel details → About)`,
      );
    }
  }
  return new Map(
    Object.entries(parsed.data).map(([channel, rule]) => [
      channel,
      { prompt: rule.prompt, mentions: new Set(rule.mentions) },
    ]),
  );
}

function parseSlackUserIds(raw: string): ReadonlySet<string> {
  return new Set(
    raw.split(",").map((part) =>
      z
        .string()
        .regex(
          /^[UW][A-Z0-9]{2,}$/u,
          "Slack user IDs look like U0123ABCDEF, or * for every workspace member",
        )
        .parse(part.trim().toUpperCase()),
    ),
  );
}

function discordConfigFromParsed(parsed: z.infer<typeof envSchema>): DiscordConfig | undefined {
  const fields = [parsed.DISCORD_BOT_TOKEN, parsed.DISCORD_ALLOWED_USER_IDS];
  if (fields.every((field) => field === undefined)) {
    if (parsed.DISCORD_ADMIN_USER_IDS !== undefined) {
      throw new Error("DISCORD_ADMIN_USER_IDS requires the Discord connector to be configured");
    }
    return undefined;
  }
  if (fields.some((field) => field === undefined)) {
    throw new Error(
      "The Discord connector needs DISCORD_BOT_TOKEN and DISCORD_ALLOWED_USER_IDS set together",
    );
  }
  return {
    botToken: parsed.DISCORD_BOT_TOKEN ?? "",
    allowedUserIds: parseDiscordUserIds(parsed.DISCORD_ALLOWED_USER_IDS ?? ""),
    adminUserIds:
      parsed.DISCORD_ADMIN_USER_IDS === undefined
        ? undefined
        : parseDiscordUserIds(parsed.DISCORD_ADMIN_USER_IDS),
  };
}

function parseDiscordUserIds(raw: string): ReadonlySet<string> {
  return new Set(
    raw.split(",").map((part) =>
      z
        .string()
        .regex(
          /^\d{15,20}$/u,
          "Discord user IDs are numeric snowflakes, such as 123456789012345678",
        )
        .parse(part.trim()),
    ),
  );
}
