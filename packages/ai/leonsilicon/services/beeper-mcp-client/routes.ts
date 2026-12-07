import {
  isRecord,
  type BoxRepairRequest,
  type BoxRepairStatus,
  type CodexRoute,
  type CodexRouteReceiptRequest,
  type CodexSendReceipt,
  type CodexRouteRequest,
  type SendReceipt,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { RemoteEndpoint, RemoteError } from "#client";

export function codexReceiptMatches(
  receipt: unknown,
  route: CodexRouteRequest,
): receipt is CodexSendReceipt {
  const identifier = "slack:" + route.channel + "/" + route.root;
  return (
    isRecord(receipt) &&
    receipt.status === "sent" &&
    receipt.room_id === route.roomId &&
    receipt.slack_identifier === identifier &&
    (receipt.codex_session_title === undefined ||
      receipt.codex_session_title === "Task " + identifier) &&
    typeof receipt.event_id === "string" &&
    /^\$.+/.test(receipt.event_id) &&
    typeof receipt.txn_id === "string" &&
    receipt.txn_id.length > 0
  );
}

export class CodexRoutes {
  private readonly endpoint: RemoteEndpoint;

  constructor(endpoint: RemoteEndpoint) {
    this.endpoint = endpoint;
  }

  private decode(result: Record<string, unknown>, route: CodexRouteRequest): CodexRoute {
    if (result.ok === false && isRecord(result.error)) {
      throw new RemoteError(
        typeof result.error.message === "string" ? result.error.message : "Codex route refused.",
        typeof result.error.code === "string" ? result.error.code : "refused",
      );
    }
    const value = result.value;
    if (result.ok === true && isRecord(value) && typeof value.routeId === "string") {
      if (value.state === "pending") return { state: "pending", routeId: value.routeId };
      if (value.state === "ready" && codexReceiptMatches(value.receipt, route)) {
        return { state: "ready", routeId: value.routeId, receipt: value.receipt };
      }
    }
    throw new RemoteError("Remote Beeper returned an invalid Codex route receipt.");
  }

  async reserve(route: CodexRouteRequest): Promise<CodexRoute> {
    return this.decode(await this.endpoint.json("/routes/codex", route), route);
  }

  async confirm(route: CodexRouteRequest, receipt: SendReceipt): Promise<void> {
    if (!codexReceiptMatches(receipt, route)) {
      throw new RemoteError("The send receipt does not match the reserved Codex route.");
    }
    const body: CodexRouteReceiptRequest = { ...route, receipt };
    const ready = this.decode(
      await this.endpoint.json("/routes/codex/receipt", { ...body }),
      route,
    );
    if (
      ready.state !== "ready" ||
      ready.receipt.event_id !== receipt.event_id ||
      ready.receipt.txn_id !== receipt.txn_id
    ) {
      throw new RemoteError("The reserved Codex route is awaiting verification.");
    }
  }
}

function repairStatus(result: Record<string, unknown>): BoxRepairStatus {
  const { repairAt, failures, detail } = result;
  const outcome = result.result;
  if (
    (repairAt !== null && typeof repairAt !== "number") ||
    typeof failures !== "number" ||
    !Number.isSafeInteger(failures) ||
    failures < 0 ||
    (outcome !== null &&
      outcome !== "ok" &&
      outcome !== "sent" &&
      outcome !== "skipped" &&
      outcome !== "failed") ||
    (detail !== null && typeof detail !== "string")
  )
    throw new RemoteError("Invalid remote Grok repair status.");
  return { repairAt, failures, result: outcome, detail };
}

export class GrokRepair {
  private readonly endpoint: RemoteEndpoint;

  constructor(endpoint: RemoteEndpoint) {
    this.endpoint = endpoint;
  }

  async request(input: BoxRepairRequest, signal?: AbortSignal): Promise<BoxRepairStatus> {
    return repairStatus(await this.endpoint.json("/repair/request", input, signal));
  }

  async status(signal?: AbortSignal): Promise<BoxRepairStatus> {
    return repairStatus(await this.endpoint.json("/repair/status", undefined, signal));
  }
}
