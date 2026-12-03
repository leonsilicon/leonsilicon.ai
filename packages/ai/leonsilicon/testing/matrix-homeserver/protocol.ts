export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function object(value: unknown): JsonObject {
  return isObject(value) ? value : {};
}

export function matrixError(status: number, errcode: string, error: string): Response {
  return Response.json({ errcode, error }, { status });
}

export function notFound(): Response {
  return matrixError(404, "M_NOT_FOUND", "Not found.");
}

export function forbidden(): Response {
  return matrixError(403, "M_FORBIDDEN", "This user is not permitted to perform the action.");
}

export function invalidParameter(): Response {
  return matrixError(400, "M_INVALID_PARAM", "Invalid parameter.");
}
