/**
 * Session transcript redaction (docs/sessions.md): applied to every event
 * before `SessionFile` serializes it to JSONL, and reused by `sensus scrub`.
 *
 * Structural fields (event type, timestamps, call/session/instance ids, usage,
 * exit codes, notes, revert metadata, image attachment metadata) are copied
 * verbatim. Text-bearing fields are scrubbed through `core/redact.ts`;
 * `tool_call.arguments` stays valid JSON by parsing, redacting the value, and
 * re-stringifying only when something changed. Unknown fields are preserved
 * and recursively redacted.
 */

import { isRecord } from "../core/util.ts"
import { normalizeKey, redactTextDetailed, redactValueDetailed } from "../core/redact.ts"

export interface RedactSessionResult<T> {
  value: T
  count: number
}

const STRUCTURAL_KEYS = new Set([
  "type",
  "ts",
  "usage",
  "exit_code",
  "aborted",
  "images",
  "keep",
  "revert",
  "revert_of",
  "revert_to",
  "note",
  "notes",
])

function isStructuralSessionKey(key: string): boolean {
  const n = normalizeKey(key)
  if (STRUCTURAL_KEYS.has(n)) return true
  if (n === "id" || n === "ids" || n.endsWith("_id") || n.endsWith("_ids")) return true
  if (n.startsWith("note_") || n.startsWith("revert_")) return true
  return false
}

/**
 * Redact one parsed session event record. Returns the possibly-updated clone
 * and the number of spans/values replaced (0 when the event was already clean).
 */
export function redactSessionEvent<T extends object>(event: T): RedactSessionResult<T> {
  if (!isRecord(event)) return { value: event, count: 0 }
  const out: Record<string, unknown> = { ...event }
  let count = 0

  for (const [key, value] of Object.entries(event)) {
    if (isStructuralSessionKey(key)) continue
    if (key === "arguments") {
      if (typeof value === "string") {
        if (value.length === 0) continue
        try {
          const parsed: unknown = JSON.parse(value)
          const r = redactValueDetailed(parsed)
          if (r.count > 0) {
            out[key] = JSON.stringify(r.value)
            count += r.count
          }
        } catch {
          const r = redactTextDetailed(value)
          if (r.count > 0) {
            out[key] = r.value
            count += r.count
          }
        }
      } else if (value !== null && typeof value === "object") {
        const r = redactValueDetailed(value)
        if (r.count > 0) {
          out[key] = r.value
          count += r.count
        }
      }
      continue
    }

    // Keep the key in context so sensitive-key classification applies to
    // unknown/future event fields as well as nested objects.
    const r = redactValueDetailed({ [key]: value })
    if (r.count > 0) {
      out[key] = (r.value as Record<string, unknown>)[key]
      count += r.count
    }
  }

  return { value: out as T, count }
}
