/**
 * `sensus scrub` (docs/operations.md): secret-hygiene pass over Sensus' own
 * local logs, transcripts, trigger log and audit log. Default is a read-only
 * dry-run; `--apply` atomically rewrites only files/lines that would change.
 *
 * Targets are derived from the config/state/runtime helpers, never from
 * arbitrary paths: `sessions/<instance>/tab-*.jsonl`, `events.jsonl(.1)`,
 * `triggers.jsonl(.1)`, `audit.jsonl`, and runtime `daemon-log.jsonl(.1)`.
 * Config, secrets, instance.json, memory notes and unrelated files are never
 * touched. Corrupt JSONL lines are preserved as-is and reported.
 */

import { randomBytes } from "node:crypto"
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import {
  eventsPath,
  sensusDataDirFrom,
  sensusStateDirFrom,
  triggersPath,
} from "./config/config/paths.ts"
import { daemonLogJsonlPath, daemonPidPath, resolveDaemonRuntimeDir } from "./daemon/paths.ts"
import { readPidFile } from "./daemon/token.ts"
import { redactText, redactValueDetailed } from "./core/redact.ts"
import { errorMessage, isRecord } from "./core/util.ts"
import { redactSessionEvent } from "./session/redact.ts"
import { redactAuditEntry } from "./agent/audit.ts"

export type ScrubFileKind = "session" | "events" | "triggers" | "audit" | "log"

export interface ScrubTarget {
  path: string
  kind: ScrubFileKind
}

export type ParsedScrubArgs =
  | { ok: true; apply: boolean; json: boolean; help: boolean }
  | { ok: false; error: string }

export const SCRUB_USAGE =
  "usage: sensus scrub [--apply] [--json]\n" +
  "  dry-run by default; --apply rewrites only redacted files atomically (0600)"

/** Parse `sensus scrub` flags; unknown flags/positionals are errors. */
export function parseScrubArgs(argv: readonly string[]): ParsedScrubArgs {
  let apply = false
  let json = false
  let help = false
  for (const arg of argv) {
    if (arg === "--apply") {
      apply = true
      continue
    }
    if (arg === "--dry-run") {
      apply = false
      continue
    }
    if (arg === "--json") {
      json = true
      continue
    }
    if (arg === "--help" || arg === "-h") {
      help = true
      continue
    }
    if (arg.startsWith("-")) return { ok: false, error: `unknown flag: ${arg}` }
    return { ok: false, error: `unexpected argument: ${arg}` }
  }
  return { ok: true, apply, json, help }
}

function isFile(path: string): boolean {
  try {
    // lstat: a symlink is not one of Sensus' own regular files.
    return lstatSync(path).isFile()
  } catch {
    return false
  }
}

function readOwnedFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    if (!fstatSync(fd).isFile()) throw new Error("not a regular file")
    return readFileSync(fd, "utf8")
  } finally {
    closeSync(fd)
  }
}

function pushIfFile(targets: ScrubTarget[], seen: Set<string>, path: string, kind: ScrubFileKind): void {
  if (seen.has(path) || !existsSync(path) || !isFile(path)) return
  seen.add(path)
  targets.push({ path, kind })
}

/** Collect only the known Sensus-owned files that exist under the env dirs. */
export function collectScrubTargets(env: NodeJS.ProcessEnv): ScrubTarget[] {
  const dataDir = sensusDataDirFrom(env)
  const stateDir = sensusStateDirFrom(env)
  const runtimeDir = resolveDaemonRuntimeDir(env)
  const targets: ScrubTarget[] = []
  const seen = new Set<string>()

  const sessionsRoot = join(dataDir, "sessions")
  let dirs: string[] = []
  try {
    dirs = readdirSync(sessionsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
  } catch {
    // no sessions yet
  }
  for (const dir of dirs) {
    const full = join(sessionsRoot, dir)
    let files: string[] = []
    try {
      files = readdirSync(full)
        .filter((f) => f.startsWith("tab-") && f.endsWith(".jsonl"))
        .sort()
    } catch {
      continue
    }
    for (const f of files) pushIfFile(targets, seen, join(full, f), "session")
  }

  const events = eventsPath(dataDir)
  pushIfFile(targets, seen, events, "events")
  pushIfFile(targets, seen, `${events}.1`, "events")
  const triggers = triggersPath(dataDir)
  pushIfFile(targets, seen, triggers, "triggers")
  pushIfFile(targets, seen, `${triggers}.1`, "triggers")
  pushIfFile(targets, seen, join(stateDir, "audit.jsonl"), "audit")
  const daemonLog = daemonLogJsonlPath(runtimeDir)
  pushIfFile(targets, seen, daemonLog, "log")
  pushIfFile(targets, seen, `${daemonLog}.1`, "log")
  return targets
}

function isAlivePid(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** Live daemon pid from the standard runtime-dir pidfile (null when idle/stale). */
export function activeDaemonPid(env: NodeJS.ProcessEnv): number | null {
  const runtimeDir = resolveDaemonRuntimeDir(env)
  const pid = readPidFile(daemonPidPath(runtimeDir))
  if (pid === null) return null
  return isAlivePid(pid) ? pid : null
}

interface LineScrubResult {
  line: string
  redactions: number
  corrupt: boolean
}

function scrubLine(kind: ScrubFileKind, rawLine: string): LineScrubResult {
  if (rawLine.trim().length === 0) return { line: rawLine, redactions: 0, corrupt: false }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawLine)
  } catch {
    return { line: rawLine, redactions: 0, corrupt: true }
  }
  if (!isRecord(parsed)) return { line: rawLine, redactions: 0, corrupt: true }

  let count = 0
  let value: Record<string, unknown> = parsed
  if (kind === "session") {
    const r = redactSessionEvent(parsed)
    value = r.value
    count = r.count
  } else if (kind === "audit") {
    const r = redactAuditEntry(parsed)
    value = r.value
    count = r.count
  } else {
    const r = redactValueDetailed(parsed)
    value = r.value
    count = r.count
  }
  if (count === 0) return { line: rawLine, redactions: 0, corrupt: false }
  return { line: JSON.stringify(value), redactions: count, corrupt: false }
}

function writeAtomicFile(path: string, content: string): void {
  const dir = dirname(path)
  const tmp = join(dir, `.${basename(path)}.scrub-${process.pid}-${randomBytes(4).toString("hex")}.tmp`)
  let fd: number | null = null
  try {
    fd = openSync(tmp, "wx", 0o600)
    writeFileSync(fd, content, "utf8")
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    chmodSync(tmp, 0o600)
    renameSync(tmp, path)
  } catch (e) {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // best effort
      }
    }
    try {
      unlinkSync(tmp)
    } catch {
      // best effort
    }
    throw e
  }
  try {
    const dfd = openSync(dir, "r")
    try {
      fsyncSync(dfd)
    } finally {
      closeSync(dfd)
    }
  } catch {
    // directory fsync is best-effort (not supported everywhere)
  }
}

export interface ScrubFileReport {
  path: string
  kind: ScrubFileKind
  redactions: number
  changedLines: number
  corruptLines: number
  changed: boolean
  applied: boolean
  error?: string
}

export interface ScrubTotals {
  files: number
  changedFiles: number
  appliedFiles: number
  redactions: number
  changedLines: number
  corruptLines: number
  errors: number
}

function processTarget(target: ScrubTarget, apply: boolean): ScrubFileReport {
  const base: ScrubFileReport = {
    path: target.path,
    kind: target.kind,
    redactions: 0,
    changedLines: 0,
    corruptLines: 0,
    changed: false,
    applied: false,
  }
  let text: string
  try {
    text = readOwnedFile(target.path)
  } catch (e) {
    return { ...base, error: redactText(errorMessage(e)) }
  }
  const lines = text.split("\n")
  const outLines = new Array<string>(lines.length)
  let redactions = 0
  let changedLines = 0
  let corruptLines = 0
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? ""
    const result = scrubLine(target.kind, raw)
    if (result.corrupt) corruptLines++
    if (result.redactions > 0) {
      redactions += result.redactions
      changedLines++
      outLines[i] = result.line
    } else {
      outLines[i] = raw
    }
  }
  const changed = changedLines > 0
  const report: ScrubFileReport = {
    ...base,
    redactions,
    changedLines,
    corruptLines,
    changed,
    applied: false,
  }
  if (apply && changed) {
    try {
      writeAtomicFile(target.path, outLines.join("\n"))
      report.applied = true
    } catch (e) {
      report.error = redactText(errorMessage(e))
    }
  }
  return report
}

function computeTotals(files: readonly ScrubFileReport[]): ScrubTotals {
  return {
    files: files.length,
    changedFiles: files.filter((f) => f.changed).length,
    appliedFiles: files.filter((f) => f.applied).length,
    redactions: files.reduce((n, f) => n + f.redactions, 0),
    changedLines: files.reduce((n, f) => n + f.changedLines, 0),
    corruptLines: files.reduce((n, f) => n + f.corruptLines, 0),
    errors: files.filter((f) => f.error !== undefined).length,
  }
}

/**
 * Run `sensus scrub`. Returns the process exit code; never prints secret
 * values. Dry-run reports counts without touching files; `--apply` refuses
 * while a daemon is active.
 */
export function runScrub(argv: readonly string[], io: { out(s: string): void; err(s: string): void }, env: NodeJS.ProcessEnv): number {
  try {
    const parsed = parseScrubArgs(argv)
    if (!parsed.ok) {
      io.err(`sensus scrub: ${parsed.error}`)
      io.err(SCRUB_USAGE)
      return 1
    }
    if (parsed.help) {
      io.out(SCRUB_USAGE)
      return 0
    }
    if (!env["HOME"] && !env["SENSUS_HOME"]) {
      io.err("sensus scrub: HOME is not set - cannot locate state directories")
      return 1
    }

    const activePid = activeDaemonPid(env)
    const warnings: string[] = []
    if (activePid !== null) {
      const warning = `daemon is active (pid ${activePid}); its files may keep changing while it runs`
      if (parsed.apply) {
        if (parsed.json) {
          const totals: ScrubTotals = {
            files: 0,
            changedFiles: 0,
            appliedFiles: 0,
            redactions: 0,
            changedLines: 0,
            corruptLines: 0,
            errors: 0,
          }
          io.out(
            JSON.stringify({
              mode: "apply",
              dryRun: false,
              refused: true,
              reason: "daemon-active",
              daemonPid: activePid,
              warnings: [warning],
              files: [],
              totals,
            }),
          )
        } else {
          io.err(
            `sensus scrub: refusing --apply while the daemon is active (pid ${activePid}); ` +
              "stop it first with `sensus daemon stop` (or `sensus kill`), then rerun",
          )
        }
        return 1
      }
      warnings.push(warning)
      if (!parsed.json) io.err(`sensus scrub: warning: ${warning}`)
    }

    const targets = collectScrubTargets(env)
    const files = targets.map((t) => processTarget(t, parsed.apply))
    const totals = computeTotals(files)
    const mode = parsed.apply ? "apply" : "dry-run"

    if (parsed.json) {
      io.out(
        JSON.stringify({
          mode,
          dryRun: !parsed.apply,
          refused: false,
          daemonPid: activePid,
          warnings,
          files,
          totals,
        }),
      )
    } else {
      if (files.length === 0) {
        io.out("sensus scrub: no local log, session, trigger, or audit files found")
      } else {
        for (const f of files) {
          const parts: string[] = []
          if (f.error !== undefined) parts.push(`error: ${f.error}`)
          parts.push(`${f.redactions} redaction(s) in ${f.changedLines} line(s)`)
          if (f.corruptLines > 0) parts.push(`${f.corruptLines} corrupt line(s) skipped`)
          if (f.applied) parts.push("rewritten")
          else if (parsed.apply && f.changed) parts.push("not rewritten")
          io.out(`  ${f.path}: ${parts.join(", ")}`)
        }
        const corrupt =
          totals.corruptLines > 0 ? `, ${totals.corruptLines} corrupt line(s) skipped` : ""
        io.out(
          `sensus scrub: ${mode}: ${totals.redactions} redaction(s) in ${totals.changedLines} line(s) ` +
            `across ${totals.files} file(s)${corrupt}`,
        )
        if (parsed.apply) {
          if (totals.changedFiles === 0) io.out("sensus scrub: nothing to rewrite")
          else if (totals.appliedFiles < totals.changedFiles) io.err("sensus scrub: some files could not be rewritten")
        } else if (totals.changedLines > 0) {
          io.out("sensus scrub: dry-run only - rerun with --apply to rewrite the affected files atomically")
        }
      }
    }
    return totals.errors > 0 ? 1 : 0
  } catch (e) {
    io.err(`sensus scrub: ${redactText(errorMessage(e))}`)
    return 1
  }
}
