import { hmacHex } from "@-/ai.leonsilicon.services.slack22linear";
import type { FeedMessage } from "#events";
import type { Delivery } from "#waker";

/** The caller sends a scoped credential derived from the sync secret. */
export async function feedWakerAuthorization(secret: string): Promise<string> {
  return `Bearer ${await hmacHex(secret, "feedwaker:select:v1")}`;
}

export async function selectWithFeedWaker(
  secret: string,
  source: FeedMessage,
): Promise<Delivery[]> {
  if (!secret) throw new Error("FeedWaker credentials are missing");
  const response = await fetch("https://feedwaker.leonsilicon.ai/select", {
    method: "POST",
    headers: {
      authorization: await feedWakerAuthorization(secret),
      "content-type": "application/json",
    },
    body: JSON.stringify(source),
    redirect: "error",
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`FeedWaker selection failed: ${response.status}`);
  return (await response.json()) as Delivery[];
}
