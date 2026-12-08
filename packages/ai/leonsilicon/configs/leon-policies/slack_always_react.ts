import { agentGroup, clientMessageId } from "#slack";

interface SlackEvent {
  client_msg_id?: unknown;
  message?: { client_msg_id?: unknown };
  _paperclip_force_process?: boolean;
}

export function shouldTrack(
  event: SlackEvent,
  ts: string | undefined,
  accepted: boolean,
  enabled: boolean,
) {
  return Boolean(
    accepted &&
    ts &&
    enabled &&
    !(event._paperclip_force_process || agentGroup(clientMessageId(event))),
  );
}
