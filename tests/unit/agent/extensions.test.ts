/**
 * Extension seam tests (docs/extensions.md): the built-in event sink
 * (noop/uds), the never-throw policy consultation, and the bounded UDS writer
 * against a real Unix socket. The session-level emit order is covered in
 * tests/unit/agent/chat/chatSession.test.ts and the host `session-start` in
 * tests/unit/agent/chat/chatHost.test.ts.
 */

import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  consultApprovalPolicy,
  createEventSink,
  JsonlEventSink,
  NoopEventSink,
  toEventV1,
  UdsEventSink,
  type ApprovalPolicy,
  type ApprovalPolicyContext,
  type SensusEvent,
} from "../../../src/agent/extensions.ts"

const shellEvent = (n: number): SensusEvent => ({
  type: "command-ran",
  ts: n,
  session: "inst",
  tool: "shell_background",
  command: `echo ${n} token=secretabc123`,
  approval: "confirm",
  agent: "copilot",
  cwd: "/tmp",
  shell: "/bin/bash",
  ok: true,
})

function makeCtx(): ApprovalPolicyContext {
  return {
    tool: "shell_background",
    args: { command: "ls" },
    decision: { gate: true },
    mode: "confirm",
    session: "inst",
    agent: "copilot",
    cwd: "/tmp",
    shell: "/bin/bash",
  }
}

describe("extensions: built-in event sink factory", () => {
  test("defaults to noop; an invalid uds config falls back to noop", () => {
    expect(createEventSink({ kind: "noop" })).toBeInstanceOf(NoopEventSink)
    expect(createEventSink({ kind: "uds" })).toBeInstanceOf(NoopEventSink) // no path
    expect(createEventSink({ kind: "uds", path: "" })).toBeInstanceOf(NoopEventSink)
    expect(createEventSink({ kind: "uds", path: "/run/sensus/events.sock" })).toBeInstanceOf(UdsEventSink)
  })

  test("the uds sink delivers newline-delimited JSON in order; a missing socket drops silently and stays bounded", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sensus-ext-uds-"))
    const sock = join(dir, "events.sock")
    const received: string[] = []
    let buffer = ""
    const server = Bun.listen({
      unix: sock,
      socket: {
        data(_socket, data) {
          buffer += new TextDecoder().decode(data)
          let idx = buffer.indexOf("\n")
          while (idx >= 0) {
            received.push(buffer.slice(0, idx))
            buffer = buffer.slice(idx + 1)
            idx = buffer.indexOf("\n")
          }
        },
      },
    })
    try {
      const sink = new UdsEventSink(sock)
      sink.emit(shellEvent(1))
      sink.emit(shellEvent(2))
      const end = Date.now() + 3000
      while (received.length < 2 && Date.now() < end) await Bun.sleep(10)
      expect(received.map((l) => (JSON.parse(l) as SensusEvent).ts)).toEqual([1, 2])
      expect(received.join("\n")).not.toContain("secretabc123")
      expect(received.join("\n")).toContain("[redacted]")
    } finally {
      server.stop(true)
      rmSync(dir, { recursive: true, force: true })
    }

    // A missing socket is a silent drop: emits never throw and the backlog is
    // bounded (drop oldest), so a stalled/absent receiver cannot grow memory.
    const missing = new UdsEventSink(join(dir, "absent.sock"), { maxQueue: 8 })
    for (let i = 0; i < 50; i++) missing.emit(shellEvent(i))
    expect(missing.pendingCount()).toBeLessThanOrEqual(8)
  })
})

describe("extensions: event redaction", () => {
  test("toEventV1 and JsonlEventSink scrub secrets while keeping valid v1 JSON", () => {
    const secret = "AbCdEfGhIjKlMnOpQrStUvWxYz123456"
    const v1 = toEventV1(
      {
        type: "command-ran",
        ts: 42,
        session: "inst",
        tool: "shell_background",
        command: `curl -H 'Authorization: Bearer abc.def-123' https://alice:pass@example.com?token=tok123 ${secret}`,
        approval: "confirm",
        agent: "copilot",
        cwd: "/tmp",
        shell: "/bin/bash",
        ok: true,
        exitCode: 0,
      },
      "instance-123",
    )
    expect(v1).not.toBeNull()
    const rawV1 = JSON.stringify(v1)
    for (const leak of ["abc.def-123", "pass@example.com", "tok123", secret]) {
      expect(rawV1).not.toContain(leak)
    }
    expect(rawV1).toContain("[redacted]")

    const dir = mkdtempSync(join(tmpdir(), "sensus-ext-jsonl-"))
    try {
      const path = join(dir, "events.jsonl")
      const sink = new JsonlEventSink({ path, instanceId: "instance-123" })
      sink.emit({
        type: "command-ran",
        ts: 1,
        session: "inst",
        tool: "shell_background",
        command: "echo token=secretabc123",
        approval: "confirm",
        agent: "copilot",
        cwd: "/tmp",
        shell: "/bin/bash",
        ok: true,
        exitCode: 0,
      })
      sink.emit({
        type: "error-raised",
        ts: 2,
        session: "inst",
        source: "tool",
        message: "failed with Bearer abc.def-123",
        tool: "write_file",
      })
      sink.flushSync()
      const raw = readFileSync(path, "utf8")
      expect(raw).not.toContain("secretabc123")
      expect(raw).not.toContain("abc.def-123")
      const records = raw
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      expect(records).toHaveLength(2)
      expect(records[0]?.["v"]).toBe(1)
      expect(records[0]?.["type"]).toBe("tool.executed")
      expect(records[0]?.["exitCode"]).toBe(0)
      expect(records[0]?.["command"]).toBe("echo token=[redacted]")
      expect(records[1]?.["message"]).toBe("failed with [redacted]")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("extensions: approval policy consultation", () => {
  test("a valid verdict passes through; null/malformed/throwing policies defer to the built-in decision", () => {
    expect(consultApprovalPolicy({ decide: () => ({ action: "deny", reason: "no" }) }, makeCtx())).toEqual({
      action: "deny",
      reason: "no",
    })
    expect(consultApprovalPolicy({ decide: () => ({ action: "allow" }) }, makeCtx())).toEqual({ action: "allow" })
    expect(consultApprovalPolicy({ decide: () => null }, makeCtx())).toBeNull()
    const malformed = { decide: () => ({ action: "wat" }) } as unknown as ApprovalPolicy
    expect(consultApprovalPolicy(malformed, makeCtx())).toBeNull()
    const throwing: ApprovalPolicy = {
      decide: () => {
        throw new Error("boom")
      },
    }
    expect(consultApprovalPolicy(throwing, makeCtx())).toBeNull()
  })
})
