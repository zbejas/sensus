import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AuditLog } from "../../../src/agent/audit.ts"

function withLog(fn: (log: AuditLog, path: string) => void, keep?: number): void {
  const dir = mkdtempSync(join(tmpdir(), "sensus-audit-"))
  const path = join(dir, "audit.jsonl")
  try {
    fn(new AuditLog({ path, keep }), path)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const fileEntry = (ts: number, before: string | null) => ({
  ts,
  session: "inst",
  kind: "file",
  tool: "write_file",
  summary: "/tmp/a.txt",
  ok: true,
  path: "/tmp/a.txt",
  before,
})

describe("AuditLog", () => {
  test("record/recent round-trip; recent returns the tail", () => {
    withLog((log) => {
      for (let i = 1; i <= 5; i++) log.record(fileEntry(i, `v${i}`))
      const last2 = log.recent(2)
      expect(last2.map((e) => e.ts)).toEqual([4, 5])
      expect(last2[1]?.before).toBe("v5")
    })
  })

  test("lastUndoable returns the newest file write; markUndone moves further back", () => {
    withLog((log) => {
      log.record({ ts: 1, session: "i", kind: "memory", tool: "memory", summary: "add", ok: true })
      log.record(fileEntry(2, "old-a"))
      log.record(fileEntry(3, "old-b"))
      expect(log.lastUndoable()?.ts).toBe(3)
      log.markUndone(3)
      expect(log.lastUndoable()?.ts).toBe(2)
      log.markUndone(2)
      expect(log.lastUndoable()).toBeNull()
    })
  })

  test("the log is bounded (oldest entries trimmed past the keep budget)", () => {
    withLog((log) => {
      for (let i = 0; i < 30; i++) log.record(fileEntry(i, `v${i}`))
      expect(log.recent(1000).length).toBeLessThanOrEqual(30)
      expect(log.recent(1)[0]?.ts).toBe(29)
    }, 5)
  })

  test("a corrupt line is skipped and an unwritable path never throws", () => {
    withLog((log, path) => {
      writeFileSync(path, `${JSON.stringify(fileEntry(1, "x"))}\nnot json\n`, "utf8")
      expect(log.recent().map((e) => e.ts)).toEqual([1])
      log.record(fileEntry(2, "y"))
      expect(log.recent().map((e) => e.ts)).toEqual([1, 2])
    })
    const bad = new AuditLog({ path: "/nonexistent-dir-xyz/audit.jsonl" })
    expect(() => bad.record(fileEntry(1, "x"))).not.toThrow()
  })

  test("secrets in audit text and before snapshots are redacted; redacted snapshots are not undoable", () => {
    withLog((log, path) => {
      const entryWithExtra: Parameters<typeof log.record>[0] & { token?: string } = {
        ts: 1,
        session: "inst",
        kind: "file",
        tool: "write_file",
        summary: "token=abc123 /tmp/api_key=sk-abcdefghijklmnop",
        ok: true,
        path: "/tmp/file?token=tok123",
        before: "API_KEY=sk-abcdefghijklmnop\nAuthorization: Bearer topsecret-xyz\nplain line\n",
        token: "unknown-field-secret",
      }
      log.record(entryWithExtra)
      const raw = readFileSync(path, "utf8")
      for (const leak of ["abc123", "sk-abcdefghijklmnop", "tok123", "topsecret-xyz", "unknown-field-secret"]) {
        expect(raw).not.toContain(leak)
      }
      const parsedEntry = JSON.parse(raw.trim()) as Record<string, unknown>
      expect(parsedEntry["token"]).toBe("[redacted]")
      const entry = JSON.parse(raw.trim()) as Record<string, unknown>
      expect(entry["before"]).toContain("[redacted]")
      expect(entry["before"]).toContain("plain line")
      expect(entry["beforeRedacted"]).toBe(true)
      expect(entry["pathRedacted"]).toBe(true)
      expect(log.recent(1)[0]?.beforeRedacted).toBe(true)
      // A redacted snapshot must never be returned as undoable.
      expect(log.lastUndoable()).toBeNull()
      // A clean file write remains undoable and is not flagged.
      log.record({
        ts: 2,
        session: "inst",
        kind: "file",
        tool: "write_file",
        summary: "/tmp/clean.txt",
        ok: true,
        path: "/tmp/clean.txt",
        before: "clean old content",
      })
      const clean = log.lastUndoable()
      expect(clean?.ts).toBe(2)
      expect(clean?.before).toBe("clean old content")
      expect(clean?.beforeRedacted).toBeUndefined()
    })
  })
})
