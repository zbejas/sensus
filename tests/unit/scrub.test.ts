import { describe, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { handleCli, parseScrubArgs, runScrub, type CliIo } from "../../src/cli.ts"
import { loadSessionFile } from "../../src/session/store.ts"
import { AuditLog } from "../../src/agent/audit.ts"

function captureIo(): { lines: string[]; errors: string[]; io: CliIo } {
  const lines: string[] = []
  const errors: string[] = []
  return { lines, errors, io: { out: (s) => lines.push(s), err: (s) => errors.push(s) } }
}

function write(path: string, content: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, "utf8")
  if (mode !== undefined) chmodSync(path, mode)
}

const jsonl = (records: readonly unknown[]): string => records.map((r) => JSON.stringify(r)).join("\n") + "\n"

interface Fixture {
  home: string
  state: string
  runtime: string
  env: NodeJS.ProcessEnv
  sessionPath: string
  eventsPath: string
  eventsRotatedPath: string
  triggersPath: string
  auditPath: string
  daemonLogPath: string
  daemonLogRotatedPath: string
  cleanup: () => void
}

function fixture(): Fixture {
  const home = mkdtempSync(join(tmpdir(), "sensus-scrub-"))
  const state = join(home, "state")
  const runtime = join(home, "runtime")
  mkdirSync(state, { recursive: true })
  mkdirSync(runtime, { recursive: true })
  const env: NodeJS.ProcessEnv = { HOME: home, SENSUS_HOME: state, SENSUS_RUNTIME_DIR: runtime }

  const sessionPath = join(state, "sessions", "inst1", "tab-1.jsonl")
  write(
    sessionPath,
    jsonl([
      { ts: 1, type: "session_start", sensus: "sensus", endpoint: "main", model: "gpt-5" },
      { ts: 2, type: "user_message", content: "use token=sessiontok123 please", extraField: "keep-me" },
      {
        ts: 3,
        type: "assistant_message",
        content: "Bearer abc.def-123",
        thinking: "password: hunter2",
        model: "gpt-5",
        usage: { promptTokens: 5, completionTokens: 7, totalTokens: 12 },
        aborted: false,
      },
      {
        ts: 4,
        type: "tool_call",
        callId: "call_123",
        name: "shell_background",
        paramsSummary: "sk-abcdefghijklmnop",
        status: "done",
        output: "ghp_abcdefghijklmnopqrstuvwxyz1234",
        exitCode: 0,
        arguments: JSON.stringify({ command: "curl https://alice:pass@example.com", api_key: "sk-abcdefghijklmnop" }),
        result: "-----BEGIN OPENSSH PRIVATE KEY-----\nMIIEow\n-----END OPENSSH PRIVATE KEY-----",
      },
      { ts: 5, type: "compaction", checkpoint: "summary api_key=compsecret123", model: "gpt-5" },
      { ts: 6, type: "revert", keep: 2, note: "revert-note-keep" },
    ]),
    0o644,
  )

  const eventsPath = join(state, "events.jsonl")
  const eventsRotatedPath = `${eventsPath}.1`
  const event = {
    v: 1,
    ts: 7,
    instanceId: "01J8Z6M6Y3Q7V9K2N4P6R8T0W2",
    session: "inst1",
    type: "tool.executed",
    tool: "shell_background",
    command: "echo token=eventtok123",
    ok: true,
    exitCode: 0,
    approval: "confirm",
    agent: "copilot",
    cwd: "/tmp",
    shell: "/bin/bash",
    extra: "unknown-field-kept",
  }
  write(eventsPath, `${JSON.stringify(event)}\n{corrupt json line\n`)
  write(eventsRotatedPath, jsonl([{ ...event, ts: 8, command: "echo Bearer rotatedsecret-xyz" }]))

  const triggersPath = join(state, "triggers.jsonl")
  write(
    triggersPath,
    jsonl([
      {
        v: 1,
        ts: 9,
        rule: 0,
        on: "tool.executed",
        event: { ...event, ts: 9, command: "echo token=triggertok123" },
      },
    ]),
  )
  write(`${triggersPath}.1`, jsonl([{ v: 1, ts: 10, rule: 0, on: "*", event: { ...event, ts: 10 } }]))

  const auditPath = join(state, "audit.jsonl")
  write(
    auditPath,
    jsonl([
      {
        ts: 11,
        session: "inst1",
        kind: "file",
        tool: "write_file",
        summary: "wrote token=audittok123",
        ok: true,
        path: "/tmp/file?token=pathtok123",
        before: "API_KEY=sk-abcdefghijklmnop\nplain\n",
      },
    ]),
  )

  const daemonLogPath = join(runtime, "daemon-log.jsonl")
  const daemonLogRotatedPath = `${daemonLogPath}.1`
  const logRecord = {
    ts: 12,
    level: "info",
    severityNumber: 9,
    msg: "shell spawned with token=logtok123",
    component: "daemon.shells",
    instanceId: "01J8Z6M6Y3Q7V9K2N4P6R8T0W2",
    attributes: { api_key: "sk-abcdefghijklmnop", cmd: "curl -H 'Authorization: Bearer abc.def-123'" },
  }
  write(daemonLogPath, jsonl([logRecord, logRecord]))
  write(daemonLogRotatedPath, jsonl([{ ...logRecord, ts: 13, msg: "rotated Bearer runtok123" }]))

  // Sentinel files outside the scrub target set must never be touched.
  write(join(state, "config.json"), JSON.stringify({ apiKey: "sk-keep-config-secret" }))
  write(join(state, "secrets.enc"), "keep-secret-store-token=do-not-touch")
  write(join(state, "instance.json"), JSON.stringify({ instanceId: "01J8Z6M6Y3Q7V9K2N4P6R8T0W2" }))
  write(join(state, "memory", "MEMORY.md"), "note with token=memorytok123\n")
  write(join(state, "memory", "HOST.md"), "host map with Bearer hostsecret-xyz\n")
  write(join(home, "arbitrary.txt"), "token=arbitrarytok123\n")
  // A symlink placed where a session transcript would live is not a Sensus file.
  symlinkSync(join(home, "arbitrary.txt"), join(state, "sessions", "inst1", "tab-symlink.jsonl"))

  return {
    home,
    state,
    runtime,
    env,
    sessionPath,
    eventsPath,
    eventsRotatedPath,
    triggersPath,
    auditPath,
    daemonLogPath,
    daemonLogRotatedPath,
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  }
}

const SECRETS = [
  "sessiontok123",
  "abc.def-123",
  "hunter2",
  "sk-abcdefghijklmnop",
  "ghp_abcdefghijklmnopqrstuvwxyz1234",
  "pass@example.com",
  "MIIEow",
  "compsecret123",
  "eventtok123",
  "rotatedsecret-xyz",
  "triggertok123",
  "audittok123",
  "pathtok123",
  "logtok123",
  "runtok123",
]

describe("cli scrub parsing", () => {
  test("defaults to dry-run; accepts --apply/--json; rejects unknown args", () => {
    expect(parseScrubArgs([])).toEqual({ ok: true, apply: false, json: false, help: false })
    expect(parseScrubArgs(["--apply", "--json"])).toEqual({ ok: true, apply: true, json: true, help: false })
    expect(parseScrubArgs(["--apply", "--dry-run"])).toEqual({ ok: true, apply: false, json: false, help: false })
    const bad = parseScrubArgs(["--nope"])
    expect(bad.ok).toBe(false)
  })

  test("dispatches headless inside a sensus pane with a clear error for bad flags", () => {
    const { lines, errors, io } = captureIo()
    expect(handleCli(["scrub", "--bogus"], io, {})).toEqual({ action: "exit", code: 1 })
    expect(errors.join("\n")).toContain("unknown flag")
    expect(lines).toEqual([])
  })
})

describe("sensus scrub", () => {
  test("dry-run reports per-file counts without modifying files and never prints secret values", () => {
    const f = fixture()
    try {
      const before = new Map<string, string>()
      for (const p of [
        f.sessionPath,
        f.eventsPath,
        f.eventsRotatedPath,
        f.triggersPath,
        f.auditPath,
        f.daemonLogPath,
        f.daemonLogRotatedPath,
      ]) {
        before.set(p, readFileSync(p, "utf8"))
      }

      const { lines, errors, io } = captureIo()
      const decision = handleCli(["scrub", "--json"], io, { ...f.env, SENSUS_ACTIVE: "1" })
      expect(decision).toEqual({ action: "exit", code: 0 })
      expect(errors).toEqual([])
      const out = lines.join("\n")
      for (const secret of SECRETS) expect(out).not.toContain(secret)
      const report = JSON.parse(out) as {
        mode: string
        files: Array<{ path: string; redactions: number; changedLines: number; applied: boolean; corruptLines: number }>
        totals: { redactions: number; changedFiles: number; corruptLines: number }
      }
      expect(report.mode).toBe("dry-run")
      expect(report.totals.redactions).toBeGreaterThan(0)
      expect(report.files.length).toBe(8)
      expect(report.files.some((file) => file.path.includes("tab-symlink"))).toBe(false)
      for (const file of report.files) {
        expect(file.redactions).toBeGreaterThan(0)
        expect(file.applied).toBe(false)
      }
      expect(report.files.find((x) => x.path === f.eventsPath)?.corruptLines).toBe(1)
      expect(report.totals.corruptLines).toBe(1)

      for (const [p, content] of before) expect(readFileSync(p, "utf8")).toBe(content)
    } finally {
      f.cleanup()
    }
  })

  test("--apply rewrites only redacted files atomically (0600), preserves JSON/unknown fields/reloadability, and is idempotent", () => {
    const f = fixture()
    try {
      const { lines, errors, io } = captureIo()
      const code = runScrub(["--apply", "--json"], io, f.env)
      expect(code).toBe(0)
      expect(errors).toEqual([])
      const out = lines.join("\n")
      for (const secret of SECRETS) expect(out).not.toContain(secret)
      const report = JSON.parse(out) as {
        mode: string
        files: Array<{ path: string; redactions: number; applied: boolean; error?: string }>
        totals: { redactions: number; appliedFiles: number; errors: number }
      }
      expect(report.mode).toBe("apply")
      expect(report.totals.errors).toBe(0)
      expect(report.totals.appliedFiles).toBe(8)

      for (const p of [
        f.sessionPath,
        f.eventsPath,
        f.eventsRotatedPath,
        f.triggersPath,
        f.triggersPath + ".1",
        f.auditPath,
        f.daemonLogPath,
        f.daemonLogRotatedPath,
      ]) {
        const raw = readFileSync(p, "utf8")
        for (const secret of SECRETS) expect(raw).not.toContain(secret)
        expect(statSync(p).mode & 0o777).toBe(0o600)
      }

      // Corrupt line is preserved verbatim and still reported.
      expect(readFileSync(f.eventsPath, "utf8")).toContain("{corrupt json line")

      // Session JSONL remains parseable and reloadable; structural fields survive.
      const sessionLines = readFileSync(f.sessionPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>)
      expect(sessionLines[1]?.["extraField"]).toBe("keep-me")
      expect(sessionLines[2]?.["usage"]).toEqual({ promptTokens: 5, completionTokens: 7, totalTokens: 12 })
      const tool = sessionLines[3] as Record<string, unknown>
      expect(tool["callId"]).toBe("call_123")
      expect(tool["exitCode"]).toBe(0)
      const args = JSON.parse(tool["arguments"] as string) as Record<string, unknown>
      expect(args["api_key"]).toBe("[redacted]")
      expect(sessionLines[4]?.["type"]).toBe("compaction")
      expect(sessionLines[5]).toMatchObject({ type: "revert", keep: 2, note: "revert-note-keep" })
      const loaded = loadSessionFile(f.sessionPath)
      expect(loaded.messages[0]?.content).toContain("[redacted]")
      expect(loaded.messages[1]?.thinking).toContain("[redacted]")
      expect(loaded.warnings).toEqual([])

      // Unknown event/log fields survive, redacted where needed.
      const eventRecord = JSON.parse(readFileSync(f.eventsPath, "utf8").split("\n")[0] ?? "{}") as Record<string, unknown>
      expect(eventRecord["extra"]).toBe("unknown-field-kept")
      expect(eventRecord["instanceId"]).toBe("01J8Z6M6Y3Q7V9K2N4P6R8T0W2")
      expect(eventRecord["exitCode"]).toBe(0)

      // Audit keeps the non-undoable marker and AuditLog agrees it cannot be undone.
      const auditEntry = JSON.parse(readFileSync(f.auditPath, "utf8").trim()) as Record<string, unknown>
      expect(auditEntry["beforeRedacted"]).toBe(true)
      expect(auditEntry["pathRedacted"]).toBe(true)
      expect(new AuditLog({ path: f.auditPath }).lastUndoable()).toBeNull()

      // Sentinel files outside the target set are untouched.
      expect(readFileSync(join(f.state, "config.json"), "utf8")).toContain("sk-keep-config-secret")
      expect(readFileSync(join(f.state, "secrets.enc"), "utf8")).toContain("do-not-touch")
      expect(readFileSync(join(f.state, "instance.json"), "utf8")).toBe(
        JSON.stringify({ instanceId: "01J8Z6M6Y3Q7V9K2N4P6R8T0W2" }),
      )
      expect(readFileSync(join(f.state, "memory", "MEMORY.md"), "utf8")).toContain("memorytok123")
      expect(readFileSync(join(f.state, "memory", "HOST.md"), "utf8")).toContain("hostsecret-xyz")
      expect(readFileSync(join(f.home, "arbitrary.txt"), "utf8")).toContain("arbitrarytok123")

      // Second apply is a no-op reporting zero redactions and leaves mtimes alone.
      const mtime = statSync(f.sessionPath).mtimeMs
      const second = captureIo()
      expect(runScrub(["--apply", "--json"], second.io, f.env)).toBe(0)
      const secondReport = JSON.parse(second.lines.join("\n")) as {
        totals: { redactions: number; appliedFiles: number; changedFiles: number }
        files: Array<{ corruptLines: number }>
      }
      expect(secondReport.totals.redactions).toBe(0)
      expect(secondReport.totals.appliedFiles).toBe(0)
      expect(secondReport.totals.changedFiles).toBe(0)
      expect(secondReport.files.reduce((n, x) => n + x.corruptLines, 0)).toBe(1)
      expect(statSync(f.sessionPath).mtimeMs).toBe(mtime)
    } finally {
      f.cleanup()
    }
  })

  test("human dry-run and apply output report counts without secret values; corrupt lines are skipped", () => {
    const f = fixture()
    try {
      const dry = captureIo()
      expect(runScrub([], dry.io, f.env)).toBe(0)
      const dryText = dry.lines.join("\n")
      expect(dryText).toContain("dry-run")
      expect(dryText).toContain("redaction(s)")
      expect(dryText).toContain("corrupt line(s) skipped")
      for (const secret of SECRETS) expect(dryText).not.toContain(secret)

      const apply = captureIo()
      expect(runScrub(["--apply"], apply.io, f.env)).toBe(0)
      const applyText = apply.lines.join("\n")
      expect(applyText).toContain("rewritten")
      for (const secret of SECRETS) expect(applyText).not.toContain(secret)
    } finally {
      f.cleanup()
    }
  })

  test("refuses --apply while the daemon is active (live pidfile), while dry-run warns", () => {
    const f = fixture()
    try {
      write(join(f.runtime, "daemon.pid"), `${process.pid}\n`)
      const before = readFileSync(f.sessionPath, "utf8")

      const applied = captureIo()
      expect(runScrub(["--apply", "--json"], applied.io, f.env)).toBe(1)
      const report = JSON.parse(applied.lines.join("\n")) as {
        refused: boolean
        reason: string
        daemonPid: number
        totals: { redactions: number }
      }
      expect(report.refused).toBe(true)
      expect(report.reason).toBe("daemon-active")
      expect(report.daemonPid).toBe(process.pid)
      expect(report.totals.redactions).toBe(0)
      expect(readFileSync(f.sessionPath, "utf8")).toBe(before)
      for (const secret of SECRETS) expect(applied.lines.join("\n")).not.toContain(secret)

      const human = captureIo()
      expect(runScrub(["--apply"], human.io, f.env)).toBe(1)
      expect(human.errors.join("\n")).toContain("daemon is active")
      expect(readFileSync(f.sessionPath, "utf8")).toBe(before)

      const dry = captureIo()
      expect(runScrub(["--json"], dry.io, f.env)).toBe(0)
      const dryReport = JSON.parse(dry.lines.join("\n")) as { warnings: string[]; totals: { redactions: number } }
      expect(dryReport.warnings.length).toBe(1)
      expect(dryReport.warnings[0]).toContain("daemon is active")
      expect(dryReport.totals.redactions).toBeGreaterThan(0)
      // Dry-run still does not modify.
      expect(readFileSync(f.sessionPath, "utf8")).toBe(before)
    } finally {
      f.cleanup()
    }
  })

  test("stale pidfile does not block --apply; --help works without HOME", () => {
    const f = fixture()
    try {
      // A dead pid is ignored (very high pid likely absent).
      write(join(f.runtime, "daemon.pid"), "999999999\n")
      const { lines, io } = captureIo()
      expect(runScrub(["--json"], io, f.env)).toBe(0)
      expect(JSON.parse(lines.join("\n")).daemonPid).toBeNull()

      const help = captureIo()
      expect(handleCli(["scrub", "--help"], help.io, {})).toEqual({ action: "exit", code: 0 })
      expect(help.lines.join("\n")).toContain("sensus scrub")
      expect(existsSync(join(f.runtime, "daemon.pid"))).toBe(true)
    } finally {
      f.cleanup()
    }
  })
})
