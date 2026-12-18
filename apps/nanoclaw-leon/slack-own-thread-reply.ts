import { slackOwnThreadReply } from "@-/ai.leonsilicon.configs.leon-policies";
import type { LeonPluginConfig } from "#config";
import { markdownToSlack, type SlackWebClient } from "#slack-client";

const CHAR_LIMIT = 3500;

export class OwnThreadReplyService {
  private readonly sentByThread = new Map<string, number[]>();
  private readonly slack: SlackWebClient;
  private readonly config: LeonPluginConfig;
  private readonly log: (level: "info" | "warn" | "error", msg: string) => void;

  constructor(opts: {
    slack: SlackWebClient;
    config: LeonPluginConfig;
    log: (level: "info" | "warn" | "error", msg: string) => void;
  }) {
    this.slack = opts.slack;
    this.config = opts.config;
    this.log = opts.log;
  }

  async execute(params: { channel: string; thread_ts: string; text: string }): Promise<unknown> {
    const { channel = "", thread_ts: thread = "", text = "" } = params;
    return slackOwnThreadReply.reply(
      {
        available: () => Boolean(this.slack.token),
        readThread: async (ch, ts) => {
          try {
            const id = await this.slack.authTest();
            const res = await this.slack.call("conversations.replies", {
              channel: ch,
              ts,
              limit: 1,
              inclusive: true,
            });
            if (!res.ok) {
              return { error: `Slack conversations.replies failed: ${res.error ?? "unknown"}` };
            }
            const messages = Array.isArray(res.messages)
              ? (res.messages as { ts?: string; user?: string; bot_id?: string }[])
              : [];
            return {
              userId: id.userId,
              botId: id.botId,
              root: messages[0],
            };
          } catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
          }
        },
        reserve: async (ch, ts, stamp) => {
          const key = `${ch}:${ts}`;
          const prev = this.sentByThread.get(key) ?? [];
          const { allowed, recent } = slackOwnThreadReply.reserveReply(
            prev,
            stamp,
            this.config.slackOwnThreadMaxPerHour,
          );
          this.sentByThread.set(key, recent);
          return allowed;
        },
        release: async (ch, ts, stamp) => {
          const key = `${ch}:${ts}`;
          const prev = this.sentByThread.get(key) ?? [];
          this.sentByThread.set(
            key,
            prev.filter((item) => item !== stamp),
          );
        },
        send: async (_target, body) => {
          const res = await this.slack.postMessage({
            channel,
            thread_ts: thread,
            text: markdownToSlack(body),
          });
          if (!res.ok) {
            return { success: false, error: res.error ?? "chat.postMessage failed" };
          }
          return { success: true, channel, thread_ts: thread, ts: res.ts };
        },
        logSend: (ch, ts) => {
          this.log("info", `slack-own-thread-reply: replied in ${ch}:${ts}`);
        },
        now: () => Date.now() / 1000,
      },
      { channel, thread, text },
      this.config.slackOwnThreadChannels,
      "SLACK_OWN_THREAD_CHANNELS",
      CHAR_LIMIT,
      this.config.slackOwnThreadMaxPerHour,
    );
  }
}
