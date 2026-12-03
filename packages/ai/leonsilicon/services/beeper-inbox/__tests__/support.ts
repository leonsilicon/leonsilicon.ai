import {
  isJsonObject,
  isRecord,
  type JsonObject,
  type JsonValue,
  type MatrixTransport,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import type { InboxAccount, InboxCrypto, InboxWriter } from "../+.ts";

export const userId = "@me:example.test";
export const bridgeUser = "@bot:example.test";
export const roomId = "!room:example.test";
export const grokRoom = "!grok:example.test";
export const dotRoom = "!dot:example.test";
export const plainRoom = "!plain:example.test";

export function fakeWriter(): InboxWriter {
  return {
    userId,
    deviceId: "TESTDEVICE",
    generation: 1,
    mode: "live",
    verified: true,
    directoryRevision: 2,
    enabled: true,
  };
}

export function fakeAccount(writer: InboxWriter): InboxAccount {
  const routes = new Map([
    [roomId, { network: "whatsapp", bridgeSender: bridgeUser, isDirect: true }],
    [grokRoom, { network: "grok", bridgeSender: bridgeUser, isDirect: true }],
    [dotRoom, { network: "chatgpt", bridgeSender: bridgeUser, isDirect: true }],
    [plainRoom, { network: "beeper", bridgeSender: null, isDirect: false }],
  ]);
  const conversation: InboxAccount["conversation"] = async (id) => {
    const route = routes.get(id);
    if (!route) return null;
    return {
      room_id: id,
      name: "Example",
      network: route.network,
      network_display_name: null,
      bridge: null,
      is_direct: route.isDirect,
      member_count: 2,
      encrypted: id !== plainRoom,
      last_activity: null,
      participants: ["Sam"],
      tags: ["m.favourite"],
      is_muted: true,
    };
  };
  return {
    writer: () => ({ ...writer }),
    deviceRevision: () => 0,
    async sendRoom(id) {
      return routes.get(id) ?? null;
    },
    async watchBridge() {},
    async bridgeStatus() {
      return null;
    },
    async backupOutbound() {},
    async status() {
      return {
        service: "beeper-inbox",
        version: "1.0.0",
        state: "ready",
        healthy: true,
        started_at: "2026-11-20T00:00:00Z",
        booted_at: null,
        account: { user_id: writer.userId },
        crypto: null,
        sync: {},
        journal: null,
        directory: null,
        recent_sends: [],
        decryption_errors_seen: 0,
        limits: { max_download_bytes: 0, max_upload_bytes: 0, max_page: 0 },
        not_supported: [],
      };
    },
    conversation,
    async searchConversations(input) {
      const conversations = [];
      for (const id of routes.keys()) {
        const row = await conversation(id);
        if (
          row &&
          (!input.network || row.network === input.network) &&
          (!input.direct_only || row.is_direct)
        )
          conversations.push(row);
      }
      return {
        conversations: conversations.slice(input.offset, input.offset + input.limit),
        total: conversations.length,
        refreshedAt: 1795000000000,
      };
    },
    async senderNames() {
      return { [userId]: "Leon" };
    },
  };
}

/** Synthetic codec for wire/transaction tests. The account supplies the real SDK in production. */
export function fakeCrypto(calls?: string[][]): InboxCrypto {
  let recovered = false;
  return {
    identity: () => ({ ed25519: "test", curve25519: "test" }),
    async receive() {},
    async flush() {},
    async assertOutboundCurrent() {},
    async restoreFromBackup(_room, session, reader) {
      if (session !== "recover") return false;
      await reader("1");
      recovered = true;
      return true;
    },
    async decrypt(envelope) {
      const ciphertext = envelope.content.ciphertext;
      if (ciphertext === "missing" || (ciphertext === "recover" && !recovered)) {
        return { kind: "missing_key", sessionId: ciphertext };
      }
      if (ciphertext === "ignored") return { kind: "ignored", reason: "unsupported_inner_type" };
      const body: JsonValue =
        ciphertext === "recover"
          ? { msgtype: "m.text", body: "restored" }
          : typeof ciphertext === "string"
            ? (JSON.parse(ciphertext) as JsonValue)
            : null;
      if (!isJsonObject(body)) return { kind: "invalid", reason: "invalid_content" };
      return { kind: "message", message: { envelope, messageType: "m.room.message", body } };
    },
    async encryptMessage({ room, content }) {
      calls?.push([...room.joinedUsers]);
      return {
        algorithm: room.algorithm,
        ciphertext: JSON.stringify(content),
        session_id: "test-session",
      };
    },
  };
}

export function wire(
  room_id: string,
  event_id: string,
  type: string,
  content: JsonObject,
  extra: JsonObject = {},
): JsonObject {
  return {
    room_id,
    event_id,
    type,
    content,
    sender: bridgeUser,
    origin_server_ts: 1795000000000,
    ...extra,
  };
}

export function responseTransport(origin: string, fetcher: typeof fetch): MatrixTransport {
  return {
    async request(method, path, body) {
      const url = new URL(path, origin);
      if (url.origin !== origin) throw new Error("test Matrix origin mismatch");
      const response = await fetcher(url, {
        method,
        ...(body === undefined
          ? {}
          : {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        const error: unknown = await response.json().catch(() => null);
        throw Object.assign(new Error("fake Matrix HTTP failure"), {
          status: response.status,
          errcode: isRecord(error) ? error.errcode : undefined,
        });
      }
      const json: unknown = await response.json();
      if (!isRecord(json)) throw new Error("test Matrix response not an object");
      return json;
    },
  };
}
