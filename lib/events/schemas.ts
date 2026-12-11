/**
 * EVT-01 (D31): typed payloads for the business_events outbox. Every event key has one zod schema; a payload is
 * checked when it is enqueued (a bad one never reaches the outbox) and again by the relay before delivery (a row
 * whose stored payload no longer parses is dead-lettered, not retried). Module keys are defined by EVT-02..07 in
 * their own files with defineBusinessEvent(); this file holds only the registry. Client-safe (zod only).
 */
import { z } from "zod";

const SCHEMAS = new Map<string, z.ZodType>();

export class BusinessEventSchemaError extends Error {
  status = 422;
  constructor(readonly eventKey: string, message: string) {
    super(message);
    this.name = "BusinessEventSchemaError";
  }
}

/** Registers the payload schema of one event key. Redefining a key with a different schema is a bug. */
export function defineBusinessEvent<S extends z.ZodType>(eventKey: string, schema: S): S {
  const existing = SCHEMAS.get(eventKey);
  if (existing && existing !== schema) throw new Error(`Business event "${eventKey}" is already defined.`);
  SCHEMAS.set(eventKey, schema);
  return schema;
}

/** The validated payload, or BusinessEventSchemaError for an unknown key or a payload that does not parse. */
export function parseBusinessEvent(eventKey: string, payload: unknown): Record<string, unknown> {
  const schema = SCHEMAS.get(eventKey);
  if (!schema) throw new BusinessEventSchemaError(eventKey, `Unknown business event "${eventKey}".`);
  const res = schema.safeParse(payload);
  if (!res.success) {
    throw new BusinessEventSchemaError(eventKey, `Invalid "${eventKey}" payload: ${res.error.issues.map((i) => `${i.path.join(".") || "(root)"} ${i.message}`).join("; ")}`);
  }
  return res.data as Record<string, unknown>;
}
