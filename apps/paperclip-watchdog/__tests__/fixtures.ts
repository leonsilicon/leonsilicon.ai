import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { SqlStorage } from "#backup-store";

/** A Durable Object's SQL storage, in memory. Blobs go in and come out as ArrayBuffers, as there. */
export function memorySql(): SqlStorage {
  const database = new DatabaseSync(":memory:");
  const number = (pragma: string) =>
    Number(Object.values(database.prepare(`PRAGMA ${pragma}`).get() ?? {})[0] ?? 0);
  return {
    exec<Row>(query: string, ...bindings: unknown[]) {
      const values = bindings.map((value) =>
        value instanceof ArrayBuffer ? new Uint8Array(value) : value,
      ) as (string | number | null | Uint8Array)[];
      const rows = database
        .prepare(query)
        .all(...values)
        .map((row) =>
          Object.fromEntries(
            Object.entries(row).map(([key, value]) => [
              key,
              value instanceof Uint8Array
                ? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
                : value,
            ]),
          ),
        );
      return { toArray: () => rows as Row[] };
    },
    get databaseSize() {
      return number("page_count") * number("page_size");
    },
  };
}

export const sha256 = (data: Uint8Array | string): string =>
  createHash("sha256").update(data).digest("hex");

/** Bytes that differ from one position to the next, so pieces put back in the wrong order show. */
export function bytes(length: number, seed = 1): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(length);
  let value = seed;
  for (let index = 0; index < length; index++) {
    value = (value * 1103515245 + 12345) & 0x7fffffff;
    data[index] = value >>> 16;
  }
  return data;
}
