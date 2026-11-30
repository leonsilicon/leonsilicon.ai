/**
 * Notifications to Zami, through Expo's push service: Zami's push tokens are Expo push tokens
 * (its Matrix pushers carry them as `pushkey`), and Expo holds Zami's APNs and FCM credentials.
 * The Zami project has no enhanced push security, so a token alone is enough (as for Zami's own
 * push gateway, zami-push.leonsilicon.com).
 */

export const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";

/** Expo's own check (expo-server-sdk's `isExpoPushToken`). */
export function isExpoPushToken(token: string): boolean {
  return (
    ((token.startsWith("ExponentPushToken[") || token.startsWith("ExpoPushToken[")) &&
      token.endsWith("]") &&
      token.length <= 200) ||
    /^[a-z\d]{8}-[a-z\d]{4}-[a-z\d]{4}-[a-z\d]{4}-[a-z\d]{12}$/i.test(token)
  );
}

export interface PushMessage {
  title: string;
  body: string;
  /** What Zami reads when the notification is tapped. */
  data: Record<string, unknown>;
  /** Seconds the notification is worth delivering (the request's remaining time). */
  ttl?: number;
}

export interface PushResult {
  sent: number;
  /** Tokens Expo says no longer reach a device: forget them. */
  dead: string[];
  errors: string[];
}

export async function sendPush(
  tokens: string[],
  message: PushMessage,
  options: { fetch?: typeof fetch; url?: string } = {},
): Promise<PushResult> {
  const result: PushResult = { sent: 0, dead: [], errors: [] };
  if (!tokens.length) return result;
  const fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  let tickets: { status?: string; details?: { error?: string }; message?: string }[] = [];
  try {
    const response = await fetchImpl(options.url ?? EXPO_PUSH_URL, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(
        tokens.map((to) => ({
          to,
          title: message.title,
          body: message.body,
          data: message.data,
          sound: "default",
          priority: "high",
          ...(message.ttl ? { ttl: Math.max(1, Math.floor(message.ttl)) } : {}),
        })),
      ),
    });
    const body = (await response.json().catch(() => ({}))) as { data?: unknown; errors?: unknown };
    if (!response.ok || !Array.isArray(body.data)) {
      result.errors.push(`Expo answered HTTP ${response.status}`);
      return result;
    }
    tickets = body.data as typeof tickets;
  } catch (error) {
    result.errors.push(`Expo can't be reached (${(error as Error).name})`);
    return result;
  }
  tickets.forEach((ticket, index) => {
    if (ticket.status === "ok") result.sent++;
    else if (ticket.details?.error === "DeviceNotRegistered") result.dead.push(tokens[index]!);
    else result.errors.push(ticket.details?.error ?? ticket.message ?? "unknown");
  });
  return result;
}
