import type { JournalEntry, RoomInfo } from "@-/ai.leonsilicon.services.beeper-contracts";
import type { Verdict } from "#decisions";

export const MAX_TEXT = 3_800;

function excerpt(value: string, limit: number): string {
  const escaped = escapeSlack(cut(value, limit));
  if (escaped.length <= limit && value.length <= limit) return escaped;
  return cut(escaped, limit - 1).replace(/&(?:[a-z]*)$/i, "") + "…";
}

export function mirrorText(
  message: JournalEntry,
  room: RoomInfo,
  sender: string,
  verdict: Verdict,
): string {
  const label =
    verdict.route === "safe"
      ? ""
      : `[${verdict.route === "spam" ? "Spam" : "Flagged"} · ${reasonLabel(verdict.reason)}] `;
  const title = excerpt((room.name ?? "Beeper conversation").replace(/\s+/g, " "), 160);
  const name = excerpt(sender.replace(/\s+/g, " "), 120);
  const origin = excerpt(room.network, 40);
  const header = `${label}${title} · ${origin} · ${name}`;
  const ids = `Chat \`${excerpt(message.roomId.replaceAll("`", "'"), 220)}\` · message \`${excerpt(message.eventId.replaceAll("`", "'"), 220)}\``;
  const attachments =
    message.attachments > 0 ? `\n${message.attachments} attachment(s) in Beeper` : "";
  const body = message.text.trim() || (message.attachments ? "[Attachment]" : "[No text]");
  return `${header}\n>>> ${excerpt(body, MAX_TEXT - header.length - ids.length - attachments.length - 10)}${attachments}\n${ids}`;
}
/** Neutralizes Slack control sequences such as `<!channel>` or `<@U123>` in text written by contacts. */
export function escapeSlack(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const REASON_LABELS: Record<string, string> = {
  ok: "ok",
  prompt_injection: "tries to instruct an AI",
  credential_or_code_request: "asks for a password, code or access",
  phishing_or_malicious_link: "phishing or a suspicious link",
  scam_or_fraud: "scam or fraud",
  impersonation: "impersonation",
  threat_or_harassment: "threat or harassment",
  promotion: "promotion",
  bulk_or_automated: "bulk or automated",
  other: "other",
  screener_unavailable: "the screener couldn't check it",
  screener_refused: "the screener refused to judge it",
};

export const reasonLabel = (reason: string): string => REASON_LABELS[reason] ?? reason;

export function cut(text: string, max: number): string {
  return text.slice(0, Math.max(0, max)).toWellFormed();
}
