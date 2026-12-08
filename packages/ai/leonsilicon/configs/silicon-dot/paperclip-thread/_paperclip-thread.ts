#!/usr/bin/env node
// paperclip-thread: talk to Paperclip in a task's Slack thread from a shell, with the same two
// tools as the slack-puppet MCP server, for sessions that can run a command but don't get Codex's
// MCP servers (Silicon Dot's ChatGPT sessions). The token comes from the cloud environment or login
// Keychain.
//
//   paperclip-thread send --channel C0123456789 --thread-ts 1795280000.123456 --from "Task slack:…" --text "…"
//   paperclip-thread read --channel C0123456789 --ts <ts of your post> [--after <cursor>] [--wait 120]
//
// --text can be left out to read the message from stdin. Prints the tool's JSON; exits 1 on a refusal.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { callTool, threadToken, KEYCHAIN_SERVICE } from "#paperclip-thread";

const [command, ...rest] = process.argv.slice(2);
const { values } = parseArgs({
  args: rest,
  options: {
    channel: { type: "string" },
    "thread-ts": { type: "string" },
    ts: { type: "string" },
    from: { type: "string" },
    text: { type: "string" },
    after: { type: "string" },
    wait: { type: "string" },
  },
  strict: true,
});
const usage = () => {
  process.stderr.write(
    "usage: paperclip-thread send --channel C… --thread-ts <ts> --from <your title> [--text …|stdin] [--wait s]\n" +
      "       paperclip-thread read --channel C… --ts <your post's ts> [--after <cursor>] [--wait s]\n",
  );
  process.exit(64);
};
if (command !== "send" && command !== "read") usage();
const token = threadToken();
if (!token) {
  process.stderr.write(
    `paperclip-thread: configure SLACK_AS_LEON_CODEX_TOKEN in the cloud environment or install the Mac login Keychain entry (${KEYCHAIN_SERVICE})\n`,
  );
  process.exit(1);
}
const wait = values.wait === undefined ? undefined : Number(values.wait);
const args: Record<string, unknown> =
  command === "send"
    ? {
        channel: values.channel,
        thread_ts: values["thread-ts"],
        from_bot: values.from,
        text: values.text ?? readFileSync(0, "utf8"),
        ...(wait === undefined ? {} : { wait_seconds: wait }),
      }
    : {
        channel: values.channel,
        ts: values.ts,
        ...(values.after ? { after: values.after } : {}),
        ...(wait === undefined ? {} : { wait_seconds: wait }),
      };
const { isError, result } = await callTool(
  command === "send" ? "paperclip_thread_send" : "paperclip_thread_read",
  args,
  token,
);
console.log(JSON.stringify(result, null, 1));
process.exit(isError ? 1 : 0);
