import {
  isRecord,
  readBoundedJson,
  type BoxRepair,
  type BoxRepairRequest,
  type BrokerHeartbeat,
  type BrokerRelease,
} from "@-/ai.leonsilicon.services.beeper-contracts";
import { enrollmentPath, equalSecret, validRelease } from "#bootstrap";
import type { GrokBoxRepairCore } from "#repair";

const headers = { "cache-control": "no-store" };
const reply = (status: number, error: string) => Response.json({ error }, { status, headers });
const bearer = (request: Request) => {
  const value = request.headers.get("authorization") ?? "";
  return value.length <= 512 && value.startsWith("Bearer ") ? value.slice(7) : "";
};

export function releaseFromJson(body: unknown): BrokerRelease {
  if (
    !isRecord(body) ||
    typeof body.commit !== "string" ||
    typeof body.upSha256 !== "string" ||
    typeof body.brokerSha256 !== "string" ||
    !validRelease(body as unknown as BrokerRelease)
  )
    throw new TypeError("Invalid Grok box release");
  return { commit: body.commit, upSha256: body.upSha256, brokerSha256: body.brokerSha256 };
}

async function bodyOf(request: Request) {
  try {
    return await readBoundedJson(request, 4096);
  } catch {
    throw new TypeError("Invalid Grok box JSON");
  }
}

export function readBoxResponse(response: Response, maxBytes: number) {
  // The bounded reader only uses the headers and streamed body common to Request and Response.
  return readBoundedJson(response as unknown as Request, maxBytes);
}

export async function boxEnrollmentHttp(request: Request, core: Pick<GrokBoxRepairCore, "redeem">) {
  if (new URL(request.url).pathname !== enrollmentPath) return reply(404, "not_found");
  if (request.method !== "POST") return reply(405, "method_not_allowed");
  try {
    const creds = await core.redeem(bearer(request), releaseFromJson(await bodyOf(request)));
    return creds ? Response.json(creds, { headers }) : reply(403, "invalid_enrollment");
  } catch (error) {
    return error instanceof TypeError ? reply(400, "invalid_release") : reply(503, "unavailable");
  }
}

export async function boxRepairHttp(
  request: Request,
  box: BoxRepair,
  auth: { repairToken?: string; heartbeatToken?: string },
) {
  const { pathname } = new URL(request.url);
  const status = pathname === "/repair/status";
  const repair = pathname === "/repair/request";
  const health = pathname === "/box/health";
  if (!status && !repair && !health) return reply(404, "not_found");
  if (request.method !== (status ? "GET" : "POST")) return reply(405, "method_not_allowed");
  const token = health ? auth.heartbeatToken : auth.repairToken;
  if (
    !token ||
    auth.heartbeatToken === auth.repairToken ||
    !(await equalSecret(bearer(request), token))
  )
    return reply(401, "unauthorized");
  try {
    if (status) return Response.json(await box.status(), { headers });
    const body = await bodyOf(request);
    if (!isRecord(body)) throw new TypeError("Invalid Grok box request body");
    if (repair) {
      const { id, requestedAt, callerProbe } = body;
      if (
        typeof id !== "string" ||
        typeof requestedAt !== "number" ||
        (callerProbe !== "healthy" && callerProbe !== "unreachable")
      )
        throw new TypeError("Invalid Grok box repair request");
      return Response.json(
        await box.request({ id, requestedAt, callerProbe } satisfies BoxRepairRequest),
        { headers },
      );
    }
    const { brokerHealthy, tailnet } = body;
    if (
      typeof brokerHealthy !== "boolean" ||
      (tailnet !== "online" && tailnet !== "offline" && tailnet !== "unknown")
    )
      throw new TypeError("Invalid Grok box heartbeat");
    await box.heartbeat({
      release: releaseFromJson(body.release),
      brokerHealthy,
      tailnet,
    } satisfies BrokerHeartbeat);
    return new Response(null, { status: 204, headers });
  } catch (error) {
    return error instanceof TypeError ? reply(400, "invalid_request") : reply(503, "unavailable");
  }
}
