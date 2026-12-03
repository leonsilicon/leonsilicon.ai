import {
  isRecord,
  readBoundedJson,
  type SlackThreadWake,
  type SlackThreadWakeSink,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { slackAgentMarker, agentOf } from "@-/ai.leonsilicon.services.slack-as-leon";

const timestamp = /^\d{9,11}\.\d{6}$/;
const channelId = /^[CG][A-Z0-9]{6,63}$/;
const eventId = /^[A-Za-z0-9_-]{1,128}$/;
const subtypes = new Set<unknown>([
  null,
  undefined,
  "bot_message",
  "thread_broadcast",
  "file_share",
  "reply_broadcast",
]);

export type { SlackThreadWake, SlackThreadWakeSink };
export type Relay = "codex" | "grok";

export async function deliverRelayWake(
  sink: SlackThreadWakeSink,
  wake: SlackThreadWake,
): Promise<void> {
  const signal = AbortSignal.timeout(4000);
  let expire: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => {
    expire = () => reject(new Error("relay wake deadline elapsed"));
    signal.addEventListener("abort", expire, { once: true });
  });
  try {
    const status = await Promise.race([sink.slackThreadChanged(wake), timeout]);
    if (status !== "accepted" && status !== "disabled") throw new Error("relay unavailable");
  } finally {
    if (expire) signal.removeEventListener("abort", expire);
  }
}

export function relayWake(
  envelope: Record<string, unknown>,
  event: Record<string, unknown>,
  workspace: string,
): { wake: SlackThreadWake; skip: Relay | null } | null {
  const { channel, thread_ts: root, ts } = event;
  const { team_id: team, event_id: id } = envelope;
  if (
    envelope.type !== "event_callback" ||
    team !== workspace ||
    (event.team !== undefined && event.team !== team) ||
    (envelope.is_ext_shared_channel !== undefined && envelope.is_ext_shared_channel !== false) ||
    event.is_ext_shared === true ||
    event.type !== "message" ||
    (event.channel_type !== "channel" && event.channel_type !== "group") ||
    !subtypes.has(event.subtype) ||
    typeof channel !== "string" ||
    !channelId.test(channel) ||
    typeof root !== "string" ||
    !timestamp.test(root) ||
    typeof ts !== "string" ||
    !timestamp.test(ts) ||
    BigInt(ts.replace(".", "")) <= BigInt(root.replace(".", "")) ||
    typeof id !== "string" ||
    !eventId.test(id)
  )
    return null;
  return {
    wake: { eventId: id, thread: { team: workspace, channel, root }, ts },
    skip: agentOf(slackAgentMarker(event)),
  };
}

/** Preserve the signed bytes through UTF-8 decoding and bound the opt-in event path. */
export async function readRelayEventBody(request: Request): Promise<string | null> {
  const max = 256 * 1024;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let size = 0;
  let body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return body + decoder.decode();
      size += value.byteLength;
      if (size > max) return null;
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function readRetirementInput(request: Request) {
  try {
    const value = await readBoundedJson(request, 1024);
    if (
      !isRecord(value) ||
      typeof value.channel !== "string" ||
      !/^[CG][A-Z0-9]{6,}$/.test(value.channel) ||
      typeof value.team !== "string" ||
      !/^T[A-Z0-9]+$/.test(value.team)
    )
      return;
    return { channel: value.channel, team: value.team };
  } catch {
    return;
  }
}
