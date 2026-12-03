import { isJsonObject } from "@-/ai.leonsilicon.services.beeper-contracts";
import type { MatrixClient } from "#client";
import { MatrixError, MatrixUnknownTokenError } from "#http";
import { MatrixJsonError } from "#json-stream";

/** Corroborate the immutable room creator with the authenticated room's current bridge state. */
export async function verifiedBridgeSender(
  matrix: Pick<MatrixClient, "roomState">,
  roomId: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  let creator: string | undefined;
  let bridge: string | undefined;
  let disputed = false;
  try {
    await matrix.roomState(
      roomId,
      (event) => {
        if (event.unsigned?.redacted_because !== undefined) return;
        if (event.outerType === "m.room.create" && event.stateKey === "") {
          creator = event.sender;
        } else if (event.outerType === "m.bridge" || event.outerType === "uk.half-shot.bridge") {
          const bot = event.content.bridgebot;
          if (typeof bot !== "string" || !bot) return;
          if (bridge !== undefined && bridge !== bot) disputed = true;
          bridge = bot;
          const protocol = event.content.protocol;
          const network = event.content.network;
          if (
            ![protocol, network].some(
              (value) => isJsonObject(value) && typeof value.id === "string" && value.id.trim(),
            )
          )
            disputed = true;
        }
      },
      signal,
    );
  } catch (error) {
    if (error instanceof MatrixUnknownTokenError) throw error;
    if (
      error instanceof MatrixJsonError ||
      (error instanceof MatrixError && (error.status === 403 || error.status === 404))
    )
      return undefined;
    throw error;
  }
  if (!disputed && creator === bridge && creator && /^@[^\s:]+:[^\s]+$/.test(creator))
    return creator;
  return undefined;
}
