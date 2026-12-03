import { createHmac } from "node:crypto";
import type { GrokCard } from "@-/ai.leonsilicon.services.beeper-contracts";
import { actionPrefix, viewCallback } from "#cards";

// The question, secret, actor and clock come from grokrelay/approvals_test.go.
export const now = 1_796_050_000_000;
export const owner = "U0LEON00001";
export const team = "T0TEAM00001";
export const app = "A0GROK00001";
export const channel = "C0TASK00001";
export const dm = "D00000001";
export const root = "1796010676.617399";
export const key = "agent-1/t1s1";
export const sampleValue = "synthetic-submitted-value-that-must-stay-ephemeral";
export const signingSecret = "offline-signature-key";
export const settings = { owner, team, app, signingSecret };
export const callbackPath = "/slack/interactivity";
export const callbackOrigin = "https://approvals.invalid";
export const viewId = "V00000001";

export function question(extra: Partial<GrokCard> = {}): GrokCard {
  return {
    key,
    bot: "Task slack:" + channel + "/" + root,
    type: "widget",
    title: "How should I sign in to Google?",
    state: "pending",
    asked_at: now - 60_000,
    options: [
      { id: "o0", label: "Ask 1Password again", style: "primary" },
      { id: "dismiss", label: "Skip" },
    ],
    slack: { channel, thread_ts: root },
    ...extra,
  };
}

export function form(extra: Partial<GrokCard> = {}): GrokCard {
  return question({
    type: "secret-request",
    title: "Stripe API key",
    options: [],
    input_label: "Enter it",
    fields: [{ key: "value", label: "Stripe API key", secret: true, multiline: true }],
    ...extra,
  });
}

export function onePassword(): GrokCard {
  return question({
    key: "agent-1/1p",
    type: "credential-request",
    title: "Sign in to Google Cloud Billing",
    onepassword: {
      access_request_id: "request-1",
      app_link: "onepassword://grant-brokered-access?access_request_reference=" + "r".repeat(40),
      logins: [{ website: "https://accounts.google.com", reason: "Billing" }],
    },
  });
}

export function click(
  ts: string,
  extra: {
    name?: string;
    value?: string;
    channel?: string;
    trigger?: string;
    actionTs?: string;
  } = {},
) {
  const destination = extra.channel ?? channel;
  return {
    type: "block_actions",
    team: { id: team },
    api_app_id: app,
    user: { id: owner },
    channel: { id: destination },
    trigger_id: extra.trigger ?? "123.456.synthetic",
    container: { type: "message", channel_id: destination, message_ts: ts },
    message: { ts },
    actions: [
      {
        action_id: actionPrefix + (extra.name ?? "option_0"),
        action_ts: extra.actionTs ?? "1796050001.000100",
        value: extra.value ?? JSON.stringify({ k: key, o: "o0" }),
      },
    ],
  };
}

export function submit(
  metadata: unknown,
  extra: { id?: string; trigger?: string; value?: string } = {},
) {
  return {
    type: "view_submission",
    team: { id: team },
    api_app_id: app,
    user: { id: owner },
    ...(extra.trigger ? { trigger_id: extra.trigger } : {}),
    view: {
      id: extra.id ?? viewId,
      callback_id: viewCallback,
      private_metadata: metadata,
      state: {
        values: { f0: { v: { type: "plain_text_input", value: extra.value ?? sampleValue } } },
      },
    },
  };
}

export function signed(
  event: object | string,
  at = now,
  origin = callbackOrigin,
  overrides: HeadersInit = {},
) {
  const body =
    typeof event === "string"
      ? event
      : new URLSearchParams({ payload: JSON.stringify(event) }).toString();
  const timestamp = String(Math.floor(at / 1_000));
  const signature = createHmac("sha256", signingSecret)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex");
  const headers = new Headers(overrides);
  if (!headers.has("content-type"))
    headers.set("content-type", "application/x-www-form-urlencoded");
  if (!headers.has("x-slack-signature")) headers.set("x-slack-signature", "v0=" + signature);
  headers.set("x-slack-request-timestamp", timestamp);
  return new Request(origin + callbackPath, { method: "POST", body, headers });
}

export function buttonValue(blocks: unknown, name: string): string {
  if (!Array.isArray(blocks)) throw new Error("Missing approval blocks");
  for (const block of blocks) {
    if (!block || !Array.isArray(block.elements)) continue;
    const button = block.elements.find(
      (element: { action_id?: string }) => element.action_id === actionPrefix + name,
    ) as { value?: unknown } | undefined;
    if (typeof button?.value === "string") return button.value;
  }
  throw new Error("Missing rendered approval button");
}
