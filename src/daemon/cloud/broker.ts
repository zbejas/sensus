/**
 * The typed cloud broker (docs/auth.md "Broker"; protocol "Scopes"/"Streams").
 *
 * This is the security boundary. The cloud sends a small typed RPC/stream
 * surface; every operation is checked against the host-local `policy.json`
 * before a local daemon WS/REST call is made (the op → scope table lives in
 * `ops.ts`; that table is the allowlist). There is deliberately no generic
 * HTTP or WebSocket proxy, no config/secrets/audit/models surface, no sudo, no
 * trust mutation, and no `terminal.kill`. The only update surface is the typed
 * `daemon.update` op, gated by `control` plus the host-local `updateDaemon`
 * flag; it runs the project's own installer and cannot choose a URL or command.
 *
 * Persisted transcripts and agent memory are exposed read-mostly and BOUNDED:
 * transcript reads never return the absolute file path, messages are clipped,
 * exports are byte-capped, and memory writes go through the same `MemoryStore`
 * (caps + safety scans) the TUI uses. Transcript deletion is the one destructive
 * op: it needs `control` AND the host-local `deleteTranscripts` opt-in.
 *
 * One cloud stream maps to ONE local Sensus WS (`LocalDaemonClient`), so each
 * browser terminal gets its own daemon cursor/role and the daemon's own
 * controller/observer semantics apply. Terminal facts are forwarded only from a
 * controller stream; the cloud can never poison the agent's terminal context
 * from an observer.
 */

import { Buffer } from "node:buffer"
import { closeSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync, type Dirent, type Stats } from "node:fs"
import { homedir } from "node:os"
import { basename, isAbsolute, join, resolve, sep } from "node:path"
import { errorMessage, isRecord } from "../../core/util.ts"
import { baseMediaType, detectImageMediaType, formatBytes, isImageMediaType } from "../../core/image.ts"
import type { AuthPolicy } from "../../auth/policy.ts"
import { isCwdAllowed, normalizeExistingPath } from "../../auth/policy.ts"
import { hasScope } from "../../auth/scopes.ts"
import { readTextWindow } from "../../agent/tools/readFile.ts"
import type { DiscoveryResult } from "./discovery.ts"
import { LocalDaemonClient, DaemonClientError, type DaemonFrame, type LocalDaemonLike } from "./daemonClient.ts"
import type { DaemonFacts, Scope, StreamKind } from "./protocol.ts"
import { CLOUD_APPROVAL_HARD_CAP_MS, CLOUD_MAX_CHAT_RUN_STREAMS, CLOUD_MAX_STREAMS, CLOUD_MAX_TERMINAL_STREAMS, RUN_DEFAULT_TIMEOUT_SEC, RUN_MAX_TIMEOUT_SEC } from "./protocol.ts"
import type { RunRecord } from "./cleanup.ts"
import type { ConnectorToCloud } from "./protocol.ts"
import { tunnelOpSpec } from "./ops.ts"
import type { DaemonUpdateOutcome } from "../../update.ts"
import { collectHostInventory, type HostInventory } from "./inventory.ts"
import {
  exportSession,
  isSafeSessionSegment,
  listSessions,
  readSession,
  resolveSessionPath,
  type SessionExportFormat,
} from "../sessions.ts"
import { MEMORY_TARGETS, emitMemoryWrite, isMemoryAction, isMemoryTarget } from "../memoryContract.ts"
import type { EventSink, MemoryResult, MemoryStore, MemoryTarget } from "../../engine/index.ts"

/** Ops the cloud may never invoke, whatever its scopes (protocol "Scopes"). */
export const BLOCKED_OPS: ReadonlySet<string> = new Set([
  "terminal.kill",
  "chat.setApproval",
  "chat.trustAdd",
  "chat.trustRevoke",
  "chat.trustRevokeAll",
  "chat.revert",
  "chat.setMcp",
  "sudo.answer",
])

/** Default/max cloud page for `transcript.list` and `transcript.read`. */
export const TRANSCRIPT_LIMIT_DEFAULT = 20
export const TRANSCRIPT_LIMIT_MAX = 50
/** Per-message content cap (characters) on `transcript.read`. */
export const TRANSCRIPT_MESSAGE_MAX_CHARS = 16_000
/** Hard byte cap on `transcript.export` content (the original size is reported). */
export const TRANSCRIPT_EXPORT_MAX_BYTES = 2 * 1024 * 1024
/** Context Inspector history rows / preview length returned to the cloud. */
export const TRANSCRIPT_CONTEXT_MAX_HISTORY = 120
export const TRANSCRIPT_CONTEXT_PREVIEW_CHARS = 160
/** `memory.read` content byte cap + entry cap. */
export const MEMORY_READ_MAX_BYTES = 64 * 1024
export const MEMORY_READ_MAX_ENTRIES = 200
/** `memory.write` content byte cap (rejected, never truncated). */
export const MEMORY_WRITE_MAX_BYTES = 64 * 1024
/** `file.read` bounds: default/max line window and returned content byte cap. */
export const FILE_READ_DEFAULT_LIMIT = 500
export const FILE_READ_MAX_LIMIT = 2000
export const FILE_READ_MAX_BYTES = 256 * 1024
/** Files above the small-file threshold stream; scan/retain work stays bounded. */
export const FILE_READ_SMALL_FILE_MAX_BYTES = 1024 * 1024
export const FILE_READ_MAX_SCAN_BYTES = 8 * 1024 * 1024
export const FILE_READ_MAX_RETAINED_BYTES = 1024 * 1024
/** `file.list` bounds: entry cap and maximum recursion depth. */
export const FILE_LIST_MAX_ENTRIES = 500
export const FILE_LIST_MAX_DEPTH = 3
/** `file.grep` bounds: pattern length, match/file caps, file/scan size, line clip. */
export const FILE_GREP_MAX_PATTERN_CHARS = 200
export const FILE_GREP_DEFAULT_LIMIT = 100
export const FILE_GREP_MAX_LIMIT = 200
export const FILE_GREP_DEFAULT_MAX_FILES = 200
export const FILE_GREP_MAX_FILES = 500
export const FILE_GREP_MAX_FILE_BYTES = 1024 * 1024
export const FILE_GREP_MAX_TOTAL_BYTES = 8 * 1024 * 1024
export const FILE_GREP_BINARY_SNIFF_BYTES = 8 * 1024
export const FILE_GREP_MAX_LINE_CHARS = 300
/** Regex matches only see a bounded line prefix; longer lines mark `truncated`. */
export const FILE_GREP_REGEX_MAX_LINE_CHARS = 4096
/** Independent traversal caps so directory trees cannot exhaust the daemon. */
export const FILE_GREP_MAX_WALK_ENTRIES = 2000
export const FILE_GREP_MAX_DEPTH = 32
/**
 * Cloud chat image caps (protocol "chat"): the cloud upload route enforces the
 * same numbers. The tunnel frame cap is 4 MiB, so 2.5 MiB raw (≈3.5 MiB as
 * base64) still fits.
 */
export const CLOUD_CHAT_IMAGE_MAX_COUNT = 2
export const CLOUD_CHAT_IMAGE_MAX_BYTES = 1_310_720 // 1.25 MiB
export const CLOUD_CHAT_IMAGES_MAX_TOTAL_BYTES = 2_621_440 // 2.5 MiB
/** Cloud chat background-task caps (protocol "chat"). */
export const CLOUD_CHAT_TASK_MAX_COUNT = 20
export const CLOUD_CHAT_TASK_TITLE_MAX_CHARS = 200
export const CLOUD_CHAT_TASK_AGENT_MAX_CHARS = 80
export const CLOUD_CHAT_TASK_DESCRIPTION_MAX_CHARS = 120
/** Fraction of a run's timeout at which the host sends its wrap-up signal. */
export const RUN_WRAP_UP_FRACTION = 0.8

/** `floor(0.8 * timeoutSec * 1000)`: the run wrap-up timer delay in ms. */
export function runWrapUpDelayMs(timeoutSec: number): number {
  return Math.floor(timeoutSec * 1000 * RUN_WRAP_UP_FRACTION)
}

/** One validated cloud chat image, in the local daemon's `chat.send` shape. */
interface CloudChatImage {
  name: string
  mediaType: string
  data: string
}

/**
 * Decode strict, canonical base64. `Buffer.from(..., "base64")` is lenient, so
 * a regex + re-encode check keeps a cloud frame from smuggling non-base64
 * bytes (or a truncated payload) into the daemon.
 */
function decodeBase64Image(data: string): Buffer | null {
  if (data.length === 0 || data.length % 4 !== 0) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null
  const bytes = Buffer.from(data, "base64")
  if (bytes.length === 0 || bytes.toString("base64") !== data) return null
  return bytes
}

/** Validate `chat.send.images` before it reaches the local daemon. */
function parseCloudChatImages(raw: unknown): { ok: true; images: CloudChatImage[] } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, images: [] }
  if (!Array.isArray(raw)) return { ok: false, message: "images must be an array" }
  if (raw.length > CLOUD_CHAT_IMAGE_MAX_COUNT) {
    return { ok: false, message: `at most ${CLOUD_CHAT_IMAGE_MAX_COUNT} images per message` }
  }
  const images: CloudChatImage[] = []
  let total = 0
  for (const item of raw) {
    if (!isRecord(item)) return { ok: false, message: "each image needs name, mediaType, and data" }
    const name = typeof item["name"] === "string" ? item["name"].trim() : ""
    const mediaType = typeof item["mediaType"] === "string" ? baseMediaType(item["mediaType"]) : ""
    const data = typeof item["data"] === "string" ? item["data"] : ""
    if (name.length === 0 || mediaType.length === 0 || data.length === 0) {
      return { ok: false, message: "each image needs name, mediaType, and data" }
    }
    if (!isImageMediaType(mediaType)) {
      return { ok: false, message: "unsupported image media type (png, jpeg, webp, gif)" }
    }
    // Base64 expands 3 bytes to 4 chars; reject impossible sizes before decode.
    if (data.length > Math.ceil(CLOUD_CHAT_IMAGE_MAX_BYTES / 3) * 4) {
      return { ok: false, message: `image exceeds ${formatBytes(CLOUD_CHAT_IMAGE_MAX_BYTES)}` }
    }
    const bytes = decodeBase64Image(data)
    if (bytes === null) return { ok: false, message: "image data is not valid base64" }
    if (bytes.length > CLOUD_CHAT_IMAGE_MAX_BYTES) {
      return { ok: false, message: `image exceeds ${formatBytes(CLOUD_CHAT_IMAGE_MAX_BYTES)}` }
    }
    total += bytes.length
    if (total > CLOUD_CHAT_IMAGES_MAX_TOTAL_BYTES) {
      return { ok: false, message: `images exceed ${formatBytes(CLOUD_CHAT_IMAGES_MAX_TOTAL_BYTES)} in total` }
    }
    // Sniff the bytes, not the label: the cloud's type is a hint, never proof.
    const detected = detectImageMediaType(bytes)
    if (detected === null || detected !== mediaType) {
      return { ok: false, message: `image data does not match ${mediaType}` }
    }
    images.push({ name: name.slice(0, 200), mediaType, data })
  }
  return { ok: true, images }
}

/** Reduce one daemon image attachment to the cloud-facing fields (no path). */
function cloudImageMeta(raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw)) return null
  const id = typeof raw["id"] === "string" && raw["id"].length > 0 ? raw["id"] : null
  const name = typeof raw["name"] === "string" && raw["name"].length > 0 ? raw["name"] : null
  const mediaType = typeof raw["mediaType"] === "string" ? baseMediaType(raw["mediaType"]) : ""
  const bytes = typeof raw["bytes"] === "number" && Number.isFinite(raw["bytes"]) && raw["bytes"] >= 0 ? raw["bytes"] : null
  if (id === null || name === null || !isImageMediaType(mediaType) || bytes === null) return null
  const width = positiveInt(raw["width"])
  const height = positiveInt(raw["height"])
  return {
    id,
    name,
    mediaType,
    bytes,
    ...(width !== null ? { width } : {}),
    ...(height !== null ? { height } : {}),
  }
}

/** Rewrite one message's `images` array to the cloud-safe metadata shape. */
function boundMessageImages(message: Record<string, unknown>): boolean {
  const images = message["images"]
  if (!Array.isArray(images)) return false
  const clean: Array<Record<string, unknown>> = []
  for (const entry of images) {
    const meta = cloudImageMeta(entry)
    if (meta !== null) clean.push(meta)
  }
  if (clean.length === 0) delete message["images"]
  else message["images"] = clean
  return true
}

/**
 * Strip absolute host paths from live chat image records before forwarding
 * `chat.message`/`chat.state`/`chat.plan` to the cloud. The cloud strips them
 * too, but a host path should never leave the host in the first place.
 */
function boundChatFrameImages(frame: DaemonFrame): boolean {
  if (frame.type !== "evt") return false
  if (frame.event === "chat.message" || frame.event === "chat.plan") {
    const message = frame["message"]
    return isRecord(message) ? boundMessageImages(message) : false
  }
  if (frame.event === "chat.state") {
    const state = frame["state"]
    if (!isRecord(state) || !Array.isArray(state["messages"])) return false
    let changed = false
    for (const message of state["messages"]) {
      if (isRecord(message)) changed = boundMessageImages(message) || changed
    }
    return changed
  }
  return false
}

const CHAT_TASK_KINDS: ReadonlySet<string> = new Set(["shell", "subagent"])
const CHAT_TASK_STATUSES: ReadonlySet<string> = new Set(["running", "done", "error", "timedout", "killed"])

/** Strict positive integer (task ids and taskKill params; no flooring). */
function positiveInteger(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null
}

function finiteNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null
}

/** Replace absolute host paths in free-form task strings before transport. */
function redactHostPaths(text: string): string {
  return text
    .replace(/(^|[^A-Za-z0-9._~%/\\-])\/(?!\/)[A-Za-z0-9._~@%+-][^\s"'`)]*/g, "$1[redacted]")
    .replace(/(^|[^A-Za-z0-9._~%/\\-])[A-Za-z]:\\[^\s"'`)]*/g, "$1[redacted]")
}

function clipTaskString(text: string, maxChars: number): string {
  const redacted = redactHostPaths(text)
  return redacted.length > maxChars ? redacted.slice(0, maxChars) : redacted
}

/** Reduce one daemon background task to the cloud-facing allowlisted fields. */
function cloudBackgroundTask(raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw)) return null
  const id = positiveInteger(raw["id"])
  const kind = raw["kind"]
  const title = raw["title"]
  const status = raw["status"]
  const startedAt = finiteNumber(raw["startedAt"])
  if (
    id === null ||
    typeof kind !== "string" ||
    !CHAT_TASK_KINDS.has(kind) ||
    typeof title !== "string" ||
    typeof status !== "string" ||
    !CHAT_TASK_STATUSES.has(status) ||
    startedAt === null
  ) {
    return null
  }
  const task: Record<string, unknown> = {
    id,
    kind,
    title: clipTaskString(title, CLOUD_CHAT_TASK_TITLE_MAX_CHARS),
    status,
    startedAt,
  }
  const finishedAt = finiteNumber(raw["finishedAt"])
  if (finishedAt !== null) task["finishedAt"] = finishedAt
  if (Object.hasOwn(raw, "exitCode")) {
    const exitCode = raw["exitCode"]
    if (exitCode === null) task["exitCode"] = null
    else {
      const code = finiteNumber(exitCode)
      if (code !== null) task["exitCode"] = code
    }
  }
  const agent = raw["agent"]
  if (typeof agent === "string") task["agent"] = clipTaskString(agent, CLOUD_CHAT_TASK_AGENT_MAX_CHARS)
  const description = raw["description"]
  if (typeof description === "string") {
    task["description"] = clipTaskString(description, CLOUD_CHAT_TASK_DESCRIPTION_MAX_CHARS)
  }
  return task
}

function boundBackgroundTasks(raw: readonly unknown[]): Array<Record<string, unknown>> {
  const clean: Array<Record<string, unknown>> = []
  for (const entry of raw) {
    const task = cloudBackgroundTask(entry)
    if (task !== null) clean.push(task)
    if (clean.length >= CLOUD_CHAT_TASK_MAX_COUNT) break
  }
  return clean
}

/** Sanitize `meta.backgroundTasks` in place, keeping every existing meta field. */
function boundChatMeta(meta: Record<string, unknown>): void {
  if (Object.hasOwn(meta, "activeJobCount")) {
    const raw = meta["activeJobCount"]
    meta["activeJobCount"] = typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0
  }
  if (!Object.hasOwn(meta, "backgroundTasks")) return
  const raw = meta["backgroundTasks"]
  meta["backgroundTasks"] = Array.isArray(raw) ? boundBackgroundTasks(raw) : []
}

/** Bound chat meta on `chat.meta` and `chat.state.meta` before forwarding. */
function boundChatFrameMeta(frame: DaemonFrame): boolean {
  if (frame.type !== "evt") return false
  if (frame.event === "chat.meta") {
    const meta = frame["meta"]
    if (!isRecord(meta)) return false
    boundChatMeta(meta)
    return true
  }
  if (frame.event === "chat.state") {
    const state = frame["state"]
    if (!isRecord(state)) return false
    const meta = state["meta"]
    if (!isRecord(meta)) return false
    boundChatMeta(meta)
    return true
  }
  return false
}

/** Chat/run stream ops the cloud may send (per chatId, see `streamSend`). */
const CHAT_STREAM_OPS: ReadonlySet<string> = new Set([
  "chat.send",
  "chat.abort",
  "chat.background",
  "chat.taskKill",
  "chat.compact",
  "chat.retry",
  "chat.answerAsk",
  "chat.planAnswer",
  "approvals.answer",
])

const TERMINAL_STREAM_OPS: ReadonlySet<string> = new Set([
  "terminal.input",
  "terminal.resize",
  "terminal.facts",
  "terminal.detach",
  "terminal.handover",
])

export type BrokerEmit = (frame: ConnectorToCloud) => void

export interface BrokerOptions {
  policy: AuthPolicy
  discover: () => Promise<DiscoveryResult>
  /** Sessions root (`<dataDir>/sessions`); transcript ops read here directly. */
  dataDir: string
  /** Test seam: a fake local daemon client. */
  clientFactory?: () => LocalDaemonLike
  /** Run registry hooks (0600 `runs.json`). */
  recordRun?: (record: RunRecord) => { ok: boolean; error?: string }
  forgetRun?: (streamId: string) => { ok: boolean; error?: string }
  /** Local-policy daemon start (`startDaemon: true`). */
  startDaemon?: () => Promise<boolean>
  /** Host-local self-update runner (`daemon.update`); absent → `update_unavailable`. */
  updateDaemon?: (input: { check: boolean; version: string | null }) => Promise<DaemonUpdateOutcome>
  /** Saved-session Context Inspector snapshot; absent → `unsupported`. */
  contextForSession?: (path: string) => { title: string; breakdown: unknown } | null
  /** True when a live chat is still appending to this transcript path. */
  isSessionOpen?: (path: string) => boolean
  /** Delete a transcript + sidecar + FTS rows; absent → `unsupported`. */
  deleteSession?: (path: string) => { ok: boolean; message?: string }
  /** Per-call memory store (same store the REST route uses); absent → `unsupported`. */
  memoryStore?: () => MemoryStore
  /** Audit sink for a committed `memory.write`. */
  events?: EventSink
  /** Host inventory collector (`host.inventory`); test seam. */
  collectInventory?: () => Promise<HostInventory>
  /** Test seam for run/wrap/approval timers; defaults to setTimeout/clearTimeout. */
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void
  now?: () => number
  maxStreams?: number
  approvalHardCapMs?: number
  onLog?: (level: "info" | "warn" | "error", message: string) => void
}

export interface RpcOutcome {
  ok: boolean
  result?: Record<string, unknown>
  code?: string
  message?: string
}

export interface StreamOpenResult {
  ok: boolean
  code?: string
  message?: string
}

type Role = "observer" | "controller"

interface StreamRecord {
  id: string
  kind: StreamKind
  client: LocalDaemonLike
  emit: BrokerEmit
  closed: boolean
  opened: boolean
  shellId: string | null
  chatId: string | null
  role: Role | null
  chatStatus: string | null
  /** Frames emitted by the daemon before `stream.opened`; flushed in order. */
  pending: Array<{ raw: string; frame: DaemonFrame }>
  offFrame: () => void
  offClose: () => void
  runTimer: ReturnType<typeof setTimeout> | null
  wrapTimer: ReturnType<typeof setTimeout> | null
  promptTimer: ReturnType<typeof setTimeout> | null
}

function positiveInt(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : null
}

function optionalString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined
}

/** A cloud page size: absent → default; non-finite/non-number → null (invalid). */
function parseLimit(raw: unknown, fallback = TRANSCRIPT_LIMIT_DEFAULT): number | null {
  if (raw === undefined) return fallback
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null
  return Math.min(TRANSCRIPT_LIMIT_MAX, Math.max(1, Math.floor(raw)))
}

/** A cloud offset: absent → 0; non-finite/non-number → null (invalid); negatives clamp. */
function parseOffset(raw: unknown): number | null {
  if (raw === undefined) return 0
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null
  return Math.max(0, Math.floor(raw))
}

/** Split `"<instance>/<base>"` on the FIRST `/`; both segments must be safe. */
function splitTranscriptId(raw: unknown): { instance: string; base: string } | null {
  if (typeof raw !== "string") return null
  const slash = raw.indexOf("/")
  if (slash <= 0) return null
  const instance = raw.slice(0, slash)
  const base = raw.slice(slash + 1)
  if (!isSafeSessionSegment(instance) || !isSafeSessionSegment(base)) return null
  return { instance, base }
}

/** One cloud-facing transcript row (never the absolute `path`). */
export interface TranscriptSummary {
  id: string
  title: string
  tab: number | null
  mtime: number
  size: number
  tags: string[]
  messages: number
  lastTs: number | null
}

/** One cloud-facing message (never `thinking`/`images`/`usage`). */
export interface TranscriptMessage {
  role: "user" | "assistant"
  content: string
  ts?: number
  model?: string
  aborted?: boolean
  truncated?: boolean
}

/** Clip a UTF-8 string to at most `maxBytes`, never splitting a code point. */
function clipUtf8(text: string, maxBytes: number): { text: string; truncated: boolean; bytes: number } {
  const bytes = Buffer.byteLength(text, "utf8")
  if (bytes <= maxBytes) return { text, truncated: false, bytes }
  let clipped = Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8")
  // A cut mid-code-point decodes to U+FFFD; drop that artifact only.
  if (clipped.endsWith("\uFFFD")) clipped = clipped.slice(0, -1)
  return { text: clipped, truncated: true, bytes }
}

/** Bound a ContextBreakdown's history rows/previews for cloud transport. */
function boundBreakdown(breakdown: unknown): unknown {
  if (!isRecord(breakdown)) return breakdown
  const history = breakdown["history"]
  if (!Array.isArray(history)) return breakdown
  const bounded = history.slice(0, TRANSCRIPT_CONTEXT_MAX_HISTORY).map((entry) => {
    if (!isRecord(entry)) return entry
    const preview = entry["preview"]
    if (typeof preview !== "string" || preview.length <= TRANSCRIPT_CONTEXT_PREVIEW_CHARS) return entry
    return { ...entry, preview: preview.slice(0, TRANSCRIPT_CONTEXT_PREVIEW_CHARS) }
  })
  return { ...breakdown, history: bounded }
}

/** Project one persisted chat record into the cloud message shape. */
function toTranscriptMessage(record: {
  role: "user" | "assistant"
  content: string
  ts?: number
  model?: string
  aborted?: boolean
}): TranscriptMessage {
  const clipped = record.content.length > TRANSCRIPT_MESSAGE_MAX_CHARS
  return {
    role: record.role,
    content: clipped ? record.content.slice(0, TRANSCRIPT_MESSAGE_MAX_CHARS) : record.content,
    ...(record.ts !== undefined ? { ts: record.ts } : {}),
    ...(record.model !== undefined ? { model: record.model } : {}),
    ...(record.aborted === true ? { aborted: true } : {}),
    ...(clipped ? { truncated: true } : {}),
  }
}

function parseDaemonRequest(raw: string): { ok: true; frame: Record<string, unknown>; id: string; op: string } | { ok: false; code: string; message: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, code: "invalid_json", message: "stream frame is not valid JSON" }
  }
  if (!isRecord(parsed) || parsed["type"] !== "req") {
    return { ok: false, code: "invalid_request", message: "stream frames must be Sensus `req` frames" }
  }
  const id = typeof parsed["id"] === "string" ? parsed["id"] : ""
  const op = typeof parsed["op"] === "string" ? parsed["op"] : ""
  if (id.length === 0 || op.length === 0) {
    return { ok: false, code: "invalid_request", message: "request frame needs id + op" }
  }
  return { ok: true, frame: parsed, id, op }
}

/** A synthetic `res` frame so the browser sees a typed stream op failure. */
export function daemonErrorFrame(id: string, code: string, message = code): string {
  return JSON.stringify({ type: "res", id, ok: false, error: code, message })
}

export class RelayBroker {
  /** The broker validates and forwards `chat.send` images (cloud `chat.images`). */
  readonly chatImages = true
  private readonly streams = new Map<string, StreamRecord>()
  private control: LocalDaemonLike | null = null
  private controlConnecting: Promise<LocalDaemonLike> | null = null
  private readonly now: () => number
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void
  private maxStreams: number
  private readonly approvalHardCapMs: number

  constructor(private readonly opts: BrokerOptions) {
    this.now = opts.now ?? Date.now
    this.setTimer =
      opts.setTimer ??
      ((fn, ms) => {
        const timer = setTimeout(fn, ms)
        timer.unref?.()
        return timer
      })
    this.clearTimer = opts.clearTimer ?? ((timer) => clearTimeout(timer))
    this.maxStreams = Math.min(CLOUD_MAX_STREAMS, Math.max(1, opts.maxStreams ?? opts.policy.maxStreams))
    this.approvalHardCapMs = Math.max(1, opts.approvalHardCapMs ?? CLOUD_APPROVAL_HARD_CAP_MS)
  }

  /** Lower the stream budget to the cloud's `hello.ok` maxStreams (never widen). */
  setMaxStreams(value: number): void {
    if (!Number.isFinite(value) || value <= 0) return
    this.maxStreams = Math.min(this.maxStreams, Math.floor(value))
  }

  /** Fresh daemon facts for `hello`/`daemon.status`. Never throws. */
  async daemonFacts(): Promise<DaemonFacts> {
    const discovery = await this.opts.discover()
    return factsFromDiscovery(discovery)
  }

  /**
   * One typed RPC. The op → scope table (`ops.ts`) is consulted first, so an
   * op without a declared scope can never be served; blocked ops stay blocked
   * regardless of scopes. The switch below only handles the declared surface.
   */
  async rpc(op: string, params: unknown): Promise<RpcOutcome> {
    if (BLOCKED_OPS.has(op)) return { ok: false, code: "blocked_op", message: `${op} is never allowed for cloud traffic` }
    const spec = tunnelOpSpec(op)
    if (spec === null) return { ok: false, code: "unknown_op", message: op }
    if (!isRecord(params) && params !== undefined) return invalidRequest("params must be an object")
    if (!hasScope(this.opts.policy.scopes, spec.scope)) return scopeError(spec.scope)
    if (spec.policyFlag === "deleteTranscripts" && this.opts.policy.deleteTranscripts !== true) {
      return {
        ok: false,
        code: "delete_disabled",
        message:
          "transcript deletion is disabled in the local cloud policy; it permanently deletes transcripts with no trash (sensus cloud scopes --delete-transcripts on)",
      }
    }
    if (spec.policyFlag === "updateDaemon" && this.opts.policy.updateDaemon !== true) {
      return {
        ok: false,
        code: "update_disabled",
        message:
          "host updates are disabled in the local cloud policy; enable them on the host with `sensus cloud scopes --update on`",
      }
    }
    if (spec.policyFlag === "readFiles" && this.opts.policy.readFiles !== true) {
      return {
        ok: false,
        code: "files_read_disabled",
        message:
          "read-only file access is disabled in the local cloud policy; enable it with `sensus cloud scopes --read-files on` and set allowed roots with --allow-cwd",
      }
    }
    if (spec.policyFlag === "inventory" && this.opts.policy.inventory !== true) {
      return {
        ok: false,
        code: "inventory_disabled",
        message:
          "host inventory is disabled in the local cloud policy; enable it with `sensus cloud scopes --inventory on`",
      }
    }
    const p = isRecord(params) ? params : {}

    switch (op) {
      case "daemon.info": {
        const discovery = await this.opts.discover()
        const facts = factsFromDiscovery(discovery)
        return {
          ok: true,
          result: {
            ...facts,
            platform: discovery.ok ? (discovery.discovery.info.platform ?? process.platform) : process.platform,
          },
        }
      }
      case "daemon.health": {
        const discovery = await this.opts.discover()
        if (!discovery.ok) return { ok: true, result: { ok: false, version: null } }
        return { ok: true, result: { ok: true, version: discovery.discovery.info.version ?? null } }
      }
      case "daemon.start": {
        if (!this.opts.policy.startDaemon) {
          return { ok: false, code: "start_disabled", message: "daemon.start is disabled in the local cloud policy" }
        }
        if (this.opts.startDaemon === undefined) {
          return { ok: false, code: "start_unavailable", message: "this relay cannot start the daemon" }
        }
        const started = await this.opts.startDaemon()
        if (!started) return { ok: false, code: "start_failed", message: "the daemon did not become healthy" }
        const facts = await this.daemonFacts()
        return { ok: true, result: { state: facts.state } }
      }
      case "daemon.update": {
        const checkRaw = p["check"]
        if (checkRaw !== undefined && typeof checkRaw !== "boolean") {
          return invalidRequest("check must be a boolean")
        }
        const versionRaw = p["version"]
        let version: string | null = null
        if (versionRaw !== undefined) {
          if (typeof versionRaw !== "string") return invalidRequest("version must be a string")
          if (versionRaw.toLowerCase() === "latest") {
            version = null
          } else {
            if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(versionRaw)) {
              return invalidRequest("version must be a release tag (letters, digits, dot, underscore, dash)")
            }
            version = versionRaw
          }
        }
        const update = this.opts.updateDaemon
        if (update === undefined) {
          return { ok: false, code: "update_unavailable", message: "this daemon cannot update itself" }
        }
        const outcome = await update({ check: checkRaw === true, version })
        if (outcome.ok) return { ok: true, result: outcome.result }
        return { ok: false, code: outcome.code, message: outcome.message }
      }
      case "terminal.list": {
        return await this.controlRequest("terminal.list", {})
      }
      case "terminal.open": {
        const cols = positiveInt(p["cols"])
        const rows = positiveInt(p["rows"])
        if (cols === null || rows === null) return invalidRequest("cols and rows are required")
        const cwd = optionalString(p["cwd"])
        if (!isCwdAllowed(this.opts.policy, cwd)) {
          return { ok: false, code: "cwd_not_allowed", message: "cwd is outside the local policy's allowedCwd" }
        }
        // `shell` is never cloud-selectable: the daemon's configured default
        // shell is the allowlisted one.
        return await this.controlRequest("terminal.open", { cols, rows, ...(cwd !== undefined ? { cwd } : {}) })
      }
      case "chat.list": {
        return await this.controlRequest("chat.list", {})
      }
      case "chat.open": {
        if (p["resume"] !== undefined) {
          return { ok: false, code: "blocked_op", message: "chat.open may not resume a raw transcript path" }
        }
        const shellId = optionalString(p["shellId"])
        if (shellId !== undefined) {
          const shells = await this.controlRequest("terminal.list", {})
          if (!shells.ok) return shells
          const list = Array.isArray(shells.result?.["shells"]) ? (shells.result["shells"] as unknown[]) : []
          const found = list.some((entry) => isRecord(entry) && entry["shellId"] === shellId)
          if (!found) return { ok: false, code: "shell_not_found", message: "the bound shell does not exist" }
        }
        const agent = optionalString(p["agent"])
        const model = optionalString(p["model"])
        return await this.controlRequest("chat.open", {
          ...(shellId !== undefined ? { shellId } : {}),
          ...(agent !== undefined ? { agent } : {}),
          ...(model !== undefined ? { model } : {}),
        })
      }
      case "transcript.list": {
        const limit = parseLimit(p["limit"])
        const offset = parseOffset(p["offset"])
        if (limit === null || offset === null) return invalidRequest("limit and offset must be numbers")
        const page = listSessions(this.opts.dataDir, { limit, offset })
        const sessions: TranscriptSummary[] = page.sessions.slice(0, TRANSCRIPT_LIMIT_MAX).map((s) => ({
          id: s.id,
          title: s.title,
          tab: s.tab,
          mtime: s.mtime,
          size: s.size,
          tags: s.tags,
          messages: s.messages,
          lastTs: s.lastTs,
        }))
        return { ok: true, result: { sessions, nextOffset: page.nextOffset } }
      }
      case "transcript.read": {
        const id = splitTranscriptId(p["id"])
        if (id === null) return notFound()
        const limit = parseLimit(p["limit"])
        const offset = parseOffset(p["offset"])
        if (limit === null || offset === null) return invalidRequest("limit and offset must be numbers")
        const page = readSession(this.opts.dataDir, id.instance, id.base, { limit, offset })
        if (page === null) return notFound()
        return {
          ok: true,
          result: {
            id: page.id,
            title: page.title,
            tags: page.tags,
            total: page.total,
            offset: page.offset,
            messages: page.messages.slice(0, TRANSCRIPT_LIMIT_MAX).map(toTranscriptMessage),
          },
        }
      }
      case "transcript.export": {
        const id = splitTranscriptId(p["id"])
        if (id === null) return notFound()
        const format = p["format"]
        if (format !== "md" && format !== "jsonl") return invalidRequest("format must be md|jsonl")
        const out = exportSession(this.opts.dataDir, id.instance, id.base, format as SessionExportFormat)
        if (out === null) return notFound()
        const clipped = clipUtf8(out.content, TRANSCRIPT_EXPORT_MAX_BYTES)
        return {
          ok: true,
          result: {
            content: clipped.text,
            contentType: out.contentType,
            truncated: clipped.truncated,
            bytes: clipped.bytes,
          },
        }
      }
      case "transcript.context": {
        const id = splitTranscriptId(p["id"])
        if (id === null) return notFound()
        const path = resolveSessionPath(this.opts.dataDir, id.instance, id.base)
        if (path === null) return notFound()
        const contextFor = this.opts.contextForSession
        if (contextFor === undefined) {
          return { ok: false, code: "unsupported", message: "session context is not available on this host" }
        }
        const view = contextFor(path)
        if (view === null) return notFound()
        return {
          ok: true,
          result: { id: `${id.instance}/${id.base}`, title: view.title, breakdown: boundBreakdown(view.breakdown) },
        }
      }
      case "transcript.delete": {
        const id = splitTranscriptId(p["id"])
        if (id === null) return notFound()
        const path = resolveSessionPath(this.opts.dataDir, id.instance, id.base)
        if (path === null) return notFound()
        if (this.opts.isSessionOpen?.(path) === true) {
          return { ok: false, code: "session_open", message: "the transcript is open in a live chat" }
        }
        const remove = this.opts.deleteSession
        if (remove === undefined) {
          return { ok: false, code: "unsupported", message: "transcript deletion is not available on this host" }
        }
        const deleted = remove(path)
        if (!deleted.ok) {
          return { ok: false, code: "delete_failed", message: deleted.message ?? "could not delete that transcript" }
        }
        return { ok: true, result: { ok: true, id: `${id.instance}/${id.base}` } }
      }
      case "memory.list": {
        const store = this.getMemoryStore()
        if (store === null) return memoryUnsupported()
        return { ok: true, result: { targets: MEMORY_TARGETS.map((target) => store.usage(target)) } }
      }
      case "memory.read": {
        const target = p["target"]
        if (!isMemoryTarget(target)) return invalidRequest("target must be memory|host|journal")
        const store = this.getMemoryStore()
        if (store === null) return memoryUnsupported()
        const read = store.readResult(target)
        const clipped = clipUtf8(read.content ?? "", MEMORY_READ_MAX_BYTES)
        const entries = (read.entries ?? []).slice(0, MEMORY_READ_MAX_ENTRIES)
        return {
          ok: true,
          result: {
            target,
            content: clipped.text,
            entries,
            usage: read.usage ?? store.usage(target),
            ...(clipped.truncated ? { truncated: true } : {}),
          },
        }
      }
      case "memory.write": {
        const target = p["target"]
        if (!isMemoryTarget(target)) return invalidRequest("target must be memory|host|journal")
        const action = p["action"]
        if (!isMemoryAction(action)) return invalidRequest("action must be add|replace|remove|rewrite|prune")
        const store = this.getMemoryStore()
        if (store === null) return memoryUnsupported()

        let result: MemoryResult
        switch (action) {
          case "add": {
            const content = memoryContent(p["content"])
            if (content === null) return invalidRequest("content is required (max 64 KiB)")
            result = store.add(target, content)
            break
          }
          case "replace": {
            const content = memoryContent(p["content"])
            const oldText = asOptionalString(p["old_text"])
            if (content === null || oldText === undefined) {
              return invalidRequest("replace needs content (max 64 KiB) + old_text")
            }
            result = store.replace(target, oldText, content)
            break
          }
          case "remove": {
            const oldText = asOptionalString(p["old_text"])
            if (oldText === undefined) return invalidRequest("remove needs old_text")
            result = store.remove(target, oldText)
            break
          }
          case "rewrite": {
            const content = memoryContent(p["content"])
            if (content === null) return invalidRequest("content is required (max 64 KiB)")
            result = store.rewrite(target, content)
            break
          }
          default: {
            // prune
            const keep = p["keep_chars"]
            if (keep !== undefined && (typeof keep !== "number" || !Number.isFinite(keep))) {
              return invalidRequest("keep_chars must be a number")
            }
            result = store.prune(target, keep as number | undefined)
            break
          }
        }

        // The audit event is identical to the REST route's; content is never logged.
        if (this.opts.events !== undefined) emitMemoryWrite(this.opts.events, result)
        return { ok: true, result: memoryResultBody(target, action, result) }
      }
      case "file.list":
        return fileList(this.opts.policy, p)
      case "file.read":
        return fileRead(this.opts.policy, p)
      case "file.grep":
        return fileGrep(this.opts.policy, p)
      case "host.inventory": {
        if (Object.keys(p).length > 0) return invalidRequest("host.inventory takes no params")
        const collect = this.opts.collectInventory ?? collectHostInventory
        try {
          const result = await collect()
          return { ok: true, result: result as unknown as Record<string, unknown> }
        } catch (e) {
          this.opts.onLog?.("warn", `host.inventory collection failed: ${errorMessage(e)}`)
          return { ok: false, code: "inventory_failed", message: "could not collect the host inventory" }
        }
      }
      default:
        // Unreachable: the op table above is the allowlist.
        return { ok: false, code: "unknown_op", message: op }
    }
  }

  /** The per-call memory store (null when this relay has no store wired). */
  private getMemoryStore(): MemoryStore | null {
    return this.opts.memoryStore === undefined ? null : this.opts.memoryStore()
  }

  /**
   * Open one typed stream. The broker emits `stream.opened` and then flushes the
   * daemon frames in the exact order they arrived, so the cloud never sees a
   * frame before the stream it belongs to.
   */
  async openStream(streamId: string, kind: StreamKind, params: unknown, emit: BrokerEmit): Promise<StreamOpenResult> {
    if (!isRecord(params)) return { ok: false, code: "invalid_request", message: "stream params must be an object" }
    if (this.streams.has(streamId)) return { ok: false, code: "stream_exists", message: "stream id is already open" }
    const limit = this.streamLimit(kind)
    if (limit !== null) return { ok: false, code: "stream_limit", message: limit }

    const client = this.opts.clientFactory?.() ?? new LocalDaemonClient({ discover: this.opts.discover })
    let record: StreamRecord | null = null
    try {
      await client.connect()
    } catch (e) {
      client.close()
      return { ok: false, code: this.errorCode(e), message: errorMessage(e) }
    }

    record = {
      id: streamId,
      kind,
      client,
      emit,
      closed: false,
      opened: false,
      shellId: null,
      chatId: null,
      role: kind === "terminal" ? "observer" : null,
      chatStatus: null,
      pending: [],
      offFrame: () => {},
      offClose: () => {},
      runTimer: null,
      wrapTimer: null,
      promptTimer: null,
    }
    this.streams.set(streamId, record)
    record.offFrame = client.onFrame((raw, frame) => this.onDaemonFrame(record!, raw, frame))
    record.offClose = client.onClose(() => {
      if (record!.closed) return
      this.failStream(record!, 1006, "daemon_disconnected")
    })

    try {
      if (kind === "terminal") return await this.openTerminalStream(record, params)
      if (kind === "chat") return await this.openChatStream(record, params)
      return await this.openRunStream(record, params)
    } catch (e) {
      // Open failures are reported by the tunnel as `stream.open.err`; never
      // also emit a `stream.closed` for a stream the cloud has not seen open.
      this.detachRecord(record)
      record.client.close()
      return { ok: false, code: this.errorCode(e), message: errorMessage(e) }
    }
  }

  /**
   * Forward one cloud `stream.send` frame after scope/op/ownership checks.
   * A rejected op yields a synthetic Sensus error `res` (never a dropped
   * socket), so the browser can render the typed failure.
   */
  streamSend(streamId: string, data: string): { ok: true } | { ok: false; id: string; code: string; message: string } {
    const record = this.streams.get(streamId)
    if (record === undefined || record.closed) {
      return { ok: false, id: "", code: "stream_not_found", message: "stream is not open" }
    }
    const parsed = parseDaemonRequest(data)
    if (!parsed.ok) return { ok: false, id: "", code: parsed.code, message: parsed.message }
    const { frame, id, op } = parsed
    if (BLOCKED_OPS.has(op)) {
      return { ok: false, id, code: "blocked_op", message: `${op} is never allowed for cloud traffic` }
    }

    if (record.kind === "terminal") {
      if (!hasScope(this.opts.policy.scopes, "view")) return { ok: false, id, code: "scope_required", message: "view" }
      if (!TERMINAL_STREAM_OPS.has(op)) return { ok: false, id, code: "blocked_op", message: `${op} is not allowed on a terminal stream` }
      if (op !== "terminal.detach" && record.role !== "controller") {
        return { ok: false, id, code: "not_controller", message: "this stream is an observer" }
      }
      if (op === "terminal.handover") {
        const to = optionalString(frame["to"])
        if (to === undefined || !this.isTerminalClient(to, record.id)) {
          return { ok: false, id, code: "invalid_request", message: "handover target is not a connector-owned terminal stream" }
        }
      }
      const rewritten = { ...frame, shellId: record.shellId ?? frame["shellId"] }
      this.sendLocal(record, JSON.stringify(rewritten), id)
      return { ok: true }
    }

    // chat/run streams: only the chat ops for THIS chat.
    const required: Scope = record.kind === "run" ? "orchestrator" : "chat"
    if (!hasScope(this.opts.policy.scopes, required)) return { ok: false, id, code: "scope_required", message: required }
    if (!CHAT_STREAM_OPS.has(op)) return { ok: false, id, code: "blocked_op", message: `${op} is not allowed on a ${record.kind} stream` }
    const chatId = record.chatId
    if (chatId === null || record.chatId === null) return { ok: false, id, code: "stream_not_found", message: "chat is not open yet" }
    const sentChatId = frame["chatId"]
    if (sentChatId !== undefined && sentChatId !== chatId) {
      return { ok: false, id, code: "invalid_request", message: "chatId does not belong to this stream" }
    }

    let normalized: Record<string, unknown>
    let audit: string | null = null
    switch (op) {
      case "approvals.answer": {
        const callId = optionalString(frame["callId"])
        const action = frame["action"]
        if (callId === undefined || (action !== "accept" && action !== "reject")) {
          return { ok: false, id, code: "invalid_request", message: "approvals.answer needs callId + accept|reject" }
        }
        if (frame["addPrefix"] !== undefined || frame["addToSession"] !== undefined || frame["trust"] !== undefined) {
          return { ok: false, id, code: "trust_not_allowed", message: "trust flags are never accepted from the cloud" }
        }
        normalized = { type: "req", id, op, chatId, callId, action }
        break
      }
      case "chat.planAnswer": {
        const messageId = positiveInt(frame["messageId"])
        const raw = frame["decisions"]
        if (messageId === null || !Array.isArray(raw)) {
          return { ok: false, id, code: "invalid_request", message: "chat.planAnswer needs messageId + decisions" }
        }
        const decisions: Array<{ callId: string; accept: boolean }> = []
        for (const item of raw) {
          if (!isRecord(item) || typeof item["callId"] !== "string" || typeof item["accept"] !== "boolean") {
            return { ok: false, id, code: "invalid_request", message: "each decision needs callId + accept" }
          }
          decisions.push({ callId: item["callId"], accept: item["accept"] })
        }
        normalized = { type: "req", id, op, chatId, messageId, decisions }
        break
      }
      case "chat.answerAsk": {
        const callId = optionalString(frame["callId"])
        const answer = frame["answer"]
        if (callId === undefined || typeof answer !== "string") {
          return { ok: false, id, code: "invalid_request", message: "chat.answerAsk needs callId + answer" }
        }
        normalized = { type: "req", id, op, chatId, callId, answer }
        break
      }
      case "chat.send": {
        const text = frame["text"]
        if (typeof text !== "string") return { ok: false, id, code: "invalid_request", message: "chat.send needs text" }
        const parsedImages = parseCloudChatImages(frame["images"])
        if (!parsedImages.ok) return { ok: false, id, code: "invalid_request", message: parsedImages.message }
        normalized = {
          type: "req",
          id,
          op,
          chatId,
          text,
          ...(parsedImages.images.length > 0 ? { images: parsedImages.images } : {}),
        }
        break
      }
      case "chat.abort":
      case "chat.compact":
      case "chat.retry":
        normalized = { type: "req", id, op, chatId }
        break
      case "chat.background":
        normalized = { type: "req", id, op, chatId }
        audit = `chat.background forwarded (${chatId})`
        break
      case "chat.taskKill": {
        const taskId = positiveInteger(frame["taskId"])
        if (taskId === null) {
          return { ok: false, id, code: "invalid_request", message: "chat.taskKill needs a positive integer taskId" }
        }
        normalized = { type: "req", id, op, chatId, taskId }
        audit = `chat.taskKill forwarded (${chatId}, task ${taskId})`
        break
      }
      default:
        return { ok: false, id, code: "blocked_op", message: op }
    }
    this.sendLocal(record, JSON.stringify(normalized), id)
    if (audit !== null) this.logMutation(audit)
    return { ok: true }
  }

  /**
   * Close one stream. Terminal → `terminal.detach` (never kill); chat →
   * `chat.detach` (the chat survives); run → abort-if-streaming then
   * kill the dedicated shell and forget the local run record. Returns false
   * for an unknown id so the tunnel can report `stream_not_found`.
   */
  async closeStream(streamId: string, reason = "closed"): Promise<boolean> {
    const record = this.streams.get(streamId)
    if (record === undefined) return false
    this.detachRecord(record)
    await this.cleanupRecord(record, reason)
    return true
  }

  /** Close every local stream (tunnel loss/shutdown). No cloud frames are sent. */
  async closeAll(reason = "tunnel_closed"): Promise<void> {
    const records = [...this.streams.values()]
    for (const record of records) this.detachRecord(record)
    await Promise.allSettled(records.map((record) => this.cleanupRecord(record, reason)))
    this.control?.close()
    this.control = null
  }

  // -- stream open ------------------------------------------------------------

  private async openTerminalStream(record: StreamRecord, params: Record<string, unknown>): Promise<StreamOpenResult> {
    if (!hasScope(this.opts.policy.scopes, "view")) return { ok: false, code: "scope_required", message: "view" }
    const wantsNew = params["new"] !== undefined
    if (wantsNew && !hasScope(this.opts.policy.scopes, "control")) return { ok: false, code: "scope_required", message: "control" }
    const requestedController = params["role"] === "controller" && hasScope(this.opts.policy.scopes, "control")
    const desiredRole: Role = wantsNew ? "controller" : requestedController ? "controller" : "observer"

    let shellId: string | null = optionalString(params["shellId"]) ?? null
    const cols = positiveInt(params["cols"])
    const rows = positiveInt(params["rows"])

    if (wantsNew) {
      const rawNew = params["new"]
      if (!isRecord(rawNew)) return { ok: false, code: "invalid_request", message: "new must be an object" }
      const newCols = positiveInt(rawNew["cols"])
      const newRows = positiveInt(rawNew["rows"])
      if (newCols === null || newRows === null) {
        return { ok: false, code: "invalid_request", message: "new.cols and new.rows are required" }
      }
      const cwd = optionalString(rawNew["cwd"])
      if (!isCwdAllowed(this.opts.policy, cwd)) {
        return { ok: false, code: "cwd_not_allowed", message: "cwd is outside the local policy's allowedCwd" }
      }
      // A cloud-selected shell is never accepted; the daemon default is used.
      const opened = await record.client.request("terminal.open", {
        cols: newCols,
        rows: newRows,
        ...(cwd !== undefined ? { cwd } : {}),
      })
      shellId = typeof opened["shellId"] === "string" ? opened["shellId"] : null
      if (shellId === null) return { ok: false, code: "daemon_error", message: "terminal.open returned no shellId" }
    }
    if (shellId === null) return { ok: false, code: "invalid_request", message: "shellId or new is required" }

    let attached: Record<string, unknown>
    try {
      attached = await record.client.request("terminal.attach", {
        shellId,
        role: desiredRole,
        ...(cols !== null ? { cols } : {}),
        ...(rows !== null ? { rows } : {}),
        ...(typeof params["cursor"] === "number" ? { cursor: params["cursor"] } : {}),
      })
    } catch (e) {
      if (desiredRole === "controller" && this.errorCode(e) === "controller_taken") {
        // The protocol's controller fallback: retry as observer and let the
        // actual role be reported in `terminal.attached`.
        record.pending = []
        attached = await record.client.request("terminal.attach", {
          shellId,
          role: "observer",
          ...(cols !== null ? { cols } : {}),
          ...(rows !== null ? { rows } : {}),
          ...(typeof params["cursor"] === "number" ? { cursor: params["cursor"] } : {}),
        })
        record.role = "observer"
      } else {
        throw e
      }
    }
    record.shellId = shellId
    record.role = attached["role"] === "controller" ? "controller" : "observer"
    this.openRecord(record, {
      shellId,
      role: record.role,
      ...(record.client.clientId !== null ? { clientId: record.client.clientId } : {}),
    })
    if (record.role === "controller" && cols !== null && rows !== null) {
      // A controller attach at its own size resizes the PTY (daemon behavior);
      // nothing extra is needed here.
    }
    return { ok: true }
  }

  private async openChatStream(record: StreamRecord, params: Record<string, unknown>): Promise<StreamOpenResult> {
    if (!hasScope(this.opts.policy.scopes, "view")) return { ok: false, code: "scope_required", message: "view" }
    const wantsNew = params["new"] !== undefined
    if (wantsNew && !hasScope(this.opts.policy.scopes, "chat")) return { ok: false, code: "scope_required", message: "chat" }
    if (wantsNew && params["resume"] !== undefined) {
      return { ok: false, code: "blocked_op", message: "a cloud chat may not resume a raw transcript path" }
    }
    if (wantsNew) {
      const rawNew = params["new"]
      if (!isRecord(rawNew)) return { ok: false, code: "invalid_request", message: "new must be an object" }
      if (rawNew["resume"] !== undefined) {
        return { ok: false, code: "blocked_op", message: "a cloud chat may not resume a raw transcript path" }
      }
      const shellId = optionalString(rawNew["shellId"])
      if (shellId !== undefined) {
        const shells = await record.client.request("terminal.list", {})
        const list = Array.isArray(shells["shells"]) ? (shells["shells"] as unknown[]) : []
        if (!list.some((entry) => isRecord(entry) && entry["shellId"] === shellId)) {
          return { ok: false, code: "shell_not_found", message: "the bound shell does not exist" }
        }
      }
      const agent = optionalString(rawNew["agent"])
      const model = optionalString(rawNew["model"])
      const opened = await record.client.request("chat.open", {
        ...(shellId !== undefined ? { shellId } : {}),
        ...(agent !== undefined ? { agent } : {}),
        ...(model !== undefined ? { model } : {}),
      })
      const chatId = typeof opened["chatId"] === "string" ? opened["chatId"] : null
      if (chatId === null) return { ok: false, code: "daemon_error", message: "chat.open returned no chatId" }
      record.chatId = chatId
      this.openRecord(record, { chatId, shellId })
      return { ok: true }
    }

    const chatId = optionalString(params["chatId"])
    if (chatId === undefined) return { ok: false, code: "invalid_request", message: "chatId or new is required" }
    const attached = await record.client.request("chat.attach", { chatId })
    const actual = typeof attached["chatId"] === "string" ? attached["chatId"] : chatId
    record.chatId = actual
    this.openRecord(record, { chatId: actual })
    return { ok: true }
  }

  private async openRunStream(record: StreamRecord, params: Record<string, unknown>): Promise<StreamOpenResult> {
    if (!hasScope(this.opts.policy.scopes, "orchestrator")) return { ok: false, code: "scope_required", message: "orchestrator" }
    const prompt = params["prompt"]
    if (typeof prompt !== "string" || prompt.length === 0) {
      return { ok: false, code: "invalid_request", message: "run.prompt is required" }
    }
    const agent = optionalString(params["agent"])
    const model = optionalString(params["model"])
    // The cloud may pin the new run chat's approval mode to the host's
    // new-chat default (or a config profile's forced confirm). Apply it with
    // the host's own slash command before the prompt, exactly like a
    // cloud-opened browser chat. This does not unblock `chat.setApproval`.
    const approval = params["approval"]
    if (approval !== undefined && approval !== "confirm" && approval !== "full-auto") {
      return { ok: false, code: "invalid_request", message: "run.approval must be confirm or full-auto" }
    }

    // Headless runs get a dedicated shell so the chat has terminal context and
    // can be released deterministically (terminal.kill closes the bound chat).
    const shell = await record.client.request("terminal.open", { cols: 80, rows: 24 }, 10_000)
    const shellId = typeof shell["shellId"] === "string" ? shell["shellId"] : null
    if (shellId === null) return { ok: false, code: "daemon_error", message: "terminal.open returned no shellId" }
    record.shellId = shellId

    let chatId: string | null = null
    try {
      const opened = await record.client.request(
        "chat.open",
        {
          shellId,
          ...(agent !== undefined ? { agent } : {}),
          ...(model !== undefined ? { model } : {}),
        },
        10_000,
      )
      chatId = typeof opened["chatId"] === "string" ? opened["chatId"] : null
    } catch (error) {
      await record.client.request("terminal.kill", { shellId }, 2_000).catch(() => {})
      return { ok: false, code: this.errorCode(error), message: errorMessage(error) }
    }
    if (chatId === null) {
      await record.client.request("terminal.kill", { shellId }, 2_000).catch(() => {})
      return { ok: false, code: "daemon_error", message: "chat.open returned no chatId" }
    }
    record.chatId = chatId

    if (approval !== undefined) {
      try {
        const applied = await record.client.request(
          "chat.send",
          { chatId, text: approval === "full-auto" ? "/yolo" : "/yolo off" },
          10_000,
        )
        if (applied["accepted"] === false) {
          await record.client.request("terminal.kill", { shellId }, 2_000).catch(() => {})
          return { ok: false, code: "chat_not_ready", message: "the run chat could not take its approval default" }
        }
      } catch (error) {
        await record.client.request("terminal.kill", { shellId }, 2_000).catch(() => {})
        return { ok: false, code: this.errorCode(error), message: errorMessage(error) }
      }
    }

    const timeoutSec = this.runTimeoutSec(params["timeoutSec"])
    const recordRun = this.opts.recordRun
    if (recordRun !== undefined) {
      const recorded = recordRun({ streamId: record.id, chatId, shellId, startedAt: this.now() })
      if (!recorded.ok) this.opts.onLog?.("warn", recorded.error ?? "could not record the run")
    }
    this.openRecord(record, { chatId, shellId })
    if (timeoutSec > 0) {
      record.runTimer = this.setTimer(() => {
        record.runTimer = null
        void this.finishRun(record, "timeout", 1000)
      }, timeoutSec * 1000)
      // Host-authored wrap-up at 80% of the timebox; the full timeout still kills.
      record.wrapTimer = this.setTimer(() => {
        record.wrapTimer = null
        void this.sendRunWrapUp(record)
      }, runWrapUpDelayMs(timeoutSec))
    }
    // Subscribe before sending: the daemon can emit events before the response.
    try {
      await record.client.request("chat.send", { chatId, text: prompt })
    } catch (error) {
      void this.finishRun(record, "run_failed", 1011)
      return { ok: false, code: this.errorCode(error), message: errorMessage(error) }
    }
    return { ok: true }
  }

  private runTimeoutSec(raw: unknown): number {
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return RUN_DEFAULT_TIMEOUT_SEC
    return Math.min(RUN_MAX_TIMEOUT_SEC, Math.max(1, Math.floor(raw)))
  }

  private openRecord(record: StreamRecord, meta: Record<string, unknown>): void {
    record.opened = true
    record.emit({ t: "stream.opened", streamId: record.id, meta })
    const pending = record.pending
    record.pending = []
    for (const frame of pending) this.emitFrame(record, frame.raw)
  }

  private onDaemonFrame(record: StreamRecord, raw: string, frame: DaemonFrame): void {
    if (record.closed) return
    if (
      record.kind === "terminal" &&
      frame.type === "evt" &&
      frame.event === "terminal.role" &&
      frame["clientId"] === record.client.clientId &&
      (frame["role"] === "controller" || frame["role"] === "observer")
    ) {
      record.role = frame["role"]
    }
    this.trackChatFrame(record, frame)
    // Image metadata and background-task summaries are host-owned; strip
    // absolute paths and bound the fields before they can reach the cloud.
    const metaChanged = boundChatFrameMeta(frame)
    const imagesChanged = boundChatFrameImages(frame)
    const payload = metaChanged || imagesChanged ? JSON.stringify(frame) : raw
    if (!record.opened) {
      record.pending.push({ raw: payload, frame })
      return
    }
    this.emitFrame(record, payload)
  }

  private emitFrame(record: StreamRecord, raw: string): void {
    try {
      record.emit({ t: "stream.frame", streamId: record.id, data: raw })
    } catch (e) {
      this.opts.onLog?.("warn", `stream frame emit failed: ${errorMessage(e)}`)
    }
  }

  /** Track chat status/prompt events for run cleanup + the prompt hard cap. */
  private trackChatFrame(record: StreamRecord, frame: DaemonFrame): void {
    if (record.kind === "terminal" || frame.type !== "evt" || typeof frame.event !== "string") return
    if (frame.event === "chat.status" && typeof frame["status"] === "string") {
      record.chatStatus = frame["status"]
      if (frame["status"] !== "streaming") {
        this.clearPromptTimer(record)
        this.clearWrapTimer(record)
      }
    } else if (frame.event === "chat.done") {
      record.chatStatus = "idle"
      this.clearPromptTimer(record)
      this.clearWrapTimer(record)
    } else if (frame.event === "approvals.request" || frame.event === "chat.plan" || frame.event === "sudo.request") {
      this.armPromptTimer(record)
    } else if (frame.event === "approvals.resolved" || frame.event === "sudo.resolved") {
      this.clearPromptTimer(record)
    }
  }

  private armPromptTimer(record: StreamRecord): void {
    if (record.promptTimer !== null) return
    record.promptTimer = this.setTimer(() => {
      record.promptTimer = null
      if (record.closed || record.chatId === null) return
      this.opts.onLog?.("warn", `pending prompt exceeded the connector hard cap (${record.chatId}); aborting the turn`)
      void record.client.request("chat.abort", { chatId: record.chatId }).catch(() => {
        // best-effort; the chat is still released on close/startup cleanup
      })
    }, this.approvalHardCapMs)
  }

  private clearPromptTimer(record: StreamRecord): void {
    if (record.promptTimer === null) return
    this.clearTimer(record.promptTimer)
    record.promptTimer = null
  }

  private clearWrapTimer(record: StreamRecord): void {
    if (record.wrapTimer === null) return
    this.clearTimer(record.wrapTimer)
    record.wrapTimer = null
  }

  /** Send the fixed host wrap-up to the run's own active chat; no-op when idle/closed. */
  private async sendRunWrapUp(record: StreamRecord): Promise<void> {
    if (record.closed || record.chatId === null) return
    if (record.chatStatus !== null && record.chatStatus !== "streaming") return
    const chatId = record.chatId
    try {
      await record.client.request("chat.wrapUp", { chatId }, 2_000)
    } catch {
      // best-effort: the timeout/cleanup path still owns the run
    }
  }

  // -- stream lifecycle -------------------------------------------------------

  private sendLocal(record: StreamRecord, raw: string, requestId: string): void {
    try {
      record.client.sendRaw(raw)
    } catch (e) {
      const code = this.errorCode(e)
      record.emit({ t: "stream.frame", streamId: record.id, data: daemonErrorFrame(requestId, code) })
    }
  }

  private streamLimit(kind: StreamKind): string | null {
    if (this.streams.size >= this.maxStreams) return `connection stream limit (${this.maxStreams}) reached`
    let terminal = 0
    let other = 0
    for (const stream of this.streams.values()) {
      if (stream.kind === "terminal") terminal += 1
      else other += 1
    }
    if (kind === "terminal" && terminal >= Math.min(CLOUD_MAX_TERMINAL_STREAMS, this.maxStreams)) {
      return "terminal stream limit reached"
    }
    if (kind !== "terminal" && other >= CLOUD_MAX_CHAT_RUN_STREAMS) return "chat/run stream limit reached"
    return null
  }

  private isTerminalClient(clientId: string, exceptStreamId: string): boolean {
    for (const stream of this.streams.values()) {
      if (stream.id === exceptStreamId) continue
      if (stream.kind !== "terminal" || stream.client.clientId === null) continue
      if (stream.client.clientId === clientId) return true
    }
    return false
  }

  /** Mark closed/remove from the map and clear timers/subscriptions. */
  private detachRecord(record: StreamRecord): void {
    if (record.closed) return
    record.closed = true
    this.streams.delete(record.id)
    this.clearPromptTimer(record)
    this.clearWrapTimer(record)
    if (record.runTimer !== null) {
      this.clearTimer(record.runTimer)
      record.runTimer = null
    }
    try {
      record.offFrame()
      record.offClose()
    } catch {
      // best-effort
    }
  }

  private async cleanupRecord(record: StreamRecord, reason: string): Promise<void> {
    const client = record.client
    try {
      if (record.kind === "terminal" && record.shellId !== null && record.role !== null) {
        // Detach, never kill. A controller detach frees the role for the local
        // TUI; the shell and any command running in it stay alive.
        await client.request("terminal.detach", { shellId: record.shellId }, 2_000).catch(() => {})
      } else if (record.kind === "chat" && record.chatId !== null) {
        // The chat survives (D4); only this stream stops observing it.
        await client.request("chat.detach", { chatId: record.chatId }, 2_000).catch(() => {})
      } else if (record.kind === "run" && record.chatId !== null) {
        // Always abort first, not only when a status event already arrived: the
        // daemon can be streaming before the first `chat.status` frame lands.
        await client.request("chat.abort", { chatId: record.chatId }, 2_000).catch(() => {})
        let closed = false
        if (record.shellId !== null) {
          try {
            await client.request("terminal.kill", { shellId: record.shellId }, 5_000)
            closed = true
          } catch (e) {
            const errorCode = this.errorCode(e)
            // An already-gone shell is clean; a transport failure keeps the run
            // record so the next startup cleanup can try again.
            if (errorCode === "shell_not_found") closed = true
            else this.opts.onLog?.("warn", `run cleanup terminal.kill failed (${errorCode})`)
          }
        }
        if (closed) this.opts.forgetRun?.(record.id)
      }
    } finally {
      client.close()
    }
    void reason
  }

  /** Async close for a timeout or a daemon-side chat release. */
  private async finishRun(record: StreamRecord, reason: string, code: number): Promise<void> {
    if (record.closed) return
    this.detachRecord(record)
    await this.cleanupRecord(record, reason)
    record.emit({ t: "stream.closed", streamId: record.id, code, reason })
  }

  private failStream(record: StreamRecord, code: number, reason: string): void {
    if (record.closed) return
    this.detachRecord(record)
    // A run chat may still exist in the daemon: keep runs.json for the next
    // startup cleanup, but close this local WS now.
    record.client.close()
    record.emit({ t: "stream.closed", streamId: record.id, code, reason })
  }

  // -- control client / RPC helpers ------------------------------------------

  private async controlClient(): Promise<LocalDaemonLike> {
    if (this.control !== null && this.control.connected) return this.control
    if (this.controlConnecting !== null) return await this.controlConnecting
    const client = this.opts.clientFactory?.() ?? new LocalDaemonClient({ discover: this.opts.discover })
    const connecting = (async () => {
      try {
        await client.connect()
      } catch (e) {
        client.close()
        throw e
      }
      client.onClose(() => {
        if (this.control === client) this.control = null
      })
      this.control = client
      return client
    })()
    this.controlConnecting = connecting
    try {
      return await connecting
    } finally {
      this.controlConnecting = null
    }
  }

  private async controlRequest(op: string, params: Record<string, unknown>): Promise<RpcOutcome> {
    try {
      const client = await this.controlClient()
      const result = await client.request(op, params)
      return { ok: true, result }
    } catch (e) {
      return { ok: false, code: this.errorCode(e), message: errorMessage(e) }
    }
  }

  private errorCode(e: unknown): string {
    if (e instanceof DaemonClientError) return e.code
    if (isRecord(e) && typeof e["code"] === "string") return e["code"]
    return "daemon_error"
  }

  private logMutation(message: string): void {
    try {
      this.opts.onLog?.("info", message)
    } catch {
      // logging is best-effort and must never fail the mutation
    }
  }
}

function scopeError(scope: Scope): RpcOutcome {
  return { ok: false, code: "scope_required", message: `the local policy does not grant ${scope}` }
}

function invalidRequest(message: string): RpcOutcome {
  return { ok: false, code: "invalid_request", message }
}

function notFound(): RpcOutcome {
  return { ok: false, code: "not_found", message: "unknown transcript" }
}

function memoryUnsupported(): RpcOutcome {
  return { ok: false, code: "unsupported", message: "memory is not available on this host" }
}

/** A store string field (REST parity: any string, including empty, is passed through). */
function asOptionalString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined
}

/** A memory write's `content`: required string, rejected (not clipped) above 64 KiB. */
function memoryContent(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  if (Buffer.byteLength(raw, "utf8") > MEMORY_WRITE_MAX_BYTES) return null
  return raw
}

/**
 * The store's result verbatim (a store-domain refusal stays a NORMAL `rpc.res`
 * with `ok:false`, exactly like the REST route's 200). Content is not logged.
 */
function memoryResultBody(target: MemoryTarget, action: string, result: MemoryResult): Record<string, unknown> {
  return {
    ok: result.ok,
    target,
    action,
    message: result.message,
    ...(result.content !== undefined ? { content: result.content } : {}),
    ...(result.entries !== undefined ? { entries: result.entries } : {}),
    ...(result.usage !== undefined ? { usage: result.usage } : {}),
    ...(result.write !== undefined ? { write: result.write } : {}),
  }
}

type FileErrorCode = "invalid_request" | "path_not_allowed" | "not_found" | "read_failed"

interface FileOpFailure {
  ok: false
  code: FileErrorCode
  message: string
}

interface FileListEntry {
  path: string
  name: string
  type: "file" | "dir" | "symlink" | "other"
  size?: number
}

interface FileGrepMatch {
  path: string
  line: number
  text: string
}

function fileFailure(code: FileErrorCode, message: string): FileOpFailure {
  return { ok: false, code, message }
}

function fileError(code: FileErrorCode, message: string): RpcOutcome {
  return fileFailure(code, message)
}

function errnoCode(e: unknown): string | undefined {
  return isRecord(e) && typeof e["code"] === "string" ? e["code"] : undefined
}

function parseFileInt(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
  name: string,
): { ok: true; value: number } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, value: fallback }
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return { ok: false, message: `${name} must be a finite number` }
  }
  return { ok: true, value: Math.min(max, Math.max(min, Math.floor(raw))) }
}

function fileRoots(policy: AuthPolicy): string[] {
  const roots: string[] = []
  const seen = new Set<string>()
  for (const raw of policy.allowedCwd) {
    if (typeof raw !== "string" || raw.length === 0) continue
    const root = normalizeExistingPath(raw)
    if (seen.has(root)) continue
    seen.add(root)
    roots.push(root)
  }
  return roots
}

function emptyFileRootsFailure(): FileOpFailure {
  return fileFailure(
    "path_not_allowed",
    "no allowed roots are configured; set them with `sensus cloud scopes --allow-cwd <absolute paths>`",
  )
}

/** True when canonical `target` equals `root` or is nested below it. */
function isPathInside(root: string, target: string): boolean {
  if (root.endsWith(sep)) return target.startsWith(root)
  return target === root || target.startsWith(root + sep)
}

type FileTargetResult = { ok: true; path: string; roots: string[] } | FileOpFailure

/**
 * Resolve one cloud-supplied path to a canonical realpath inside an allowed
 * root. Rejects NULs, relative paths with ambiguous roots, and symlink
 * escapes (containment is checked after `realpath`).
 */
function resolveFileTarget(policy: AuthPolicy, rawPath: string): FileTargetResult {
  if (rawPath.length === 0) return fileFailure("invalid_request", "path must not be empty")
  if (rawPath.includes("\0")) return fileFailure("invalid_request", "path contains a NUL byte")
  const roots = fileRoots(policy)
  if (roots.length === 0) return emptyFileRootsFailure()
  let expanded = rawPath
  if (expanded === "~") expanded = homedir()
  else if (expanded.startsWith("~/")) expanded = join(homedir(), expanded.slice(2))
  let candidate: string
  if (isAbsolute(expanded)) {
    candidate = resolve(expanded)
  } else {
    if (roots.length !== 1) {
      return fileFailure(
        "path_not_allowed",
        "relative paths are only allowed when the host policy has exactly one allowed root; pass an absolute path",
      )
    }
    const root = roots[0]
    if (root === undefined) return emptyFileRootsFailure()
    candidate = resolve(root, expanded)
  }
  let canonical: string
  try {
    canonical = realpathSync(candidate)
  } catch (e) {
    const code = errnoCode(e)
    if (code === "ENOENT" || code === "ENOTDIR") return fileFailure("not_found", "path not found")
    if (code === "ELOOP") return fileFailure("path_not_allowed", "path could not be resolved inside the allowed roots")
    return fileFailure("read_failed", `cannot resolve path: ${errorMessage(e)}`)
  }
  if (!roots.some((root) => isPathInside(root, canonical))) {
    return fileFailure("path_not_allowed", "path is outside the allowed roots")
  }
  return { ok: true, path: canonical, roots }
}

function statFileTarget(canonical: string): { ok: true; stat: Stats } | FileOpFailure {
  try {
    return { ok: true, stat: statSync(canonical) }
  } catch (e) {
    const code = errnoCode(e)
    if (code === "ENOENT" || code === "ENOTDIR") return fileFailure("not_found", "path not found")
    return fileFailure("read_failed", `cannot stat path: ${errorMessage(e)}`)
  }
}

/** `file.read`: bounded 1-based line window of one regular file inside the roots. */
function fileRead(policy: AuthPolicy, p: Record<string, unknown>): RpcOutcome {
  try {
    const rawPath = p["path"]
    if (typeof rawPath !== "string") return fileError("invalid_request", "path must be a string")
    const offsetArg = parseFileInt(p["offset"], 1, 1, Number.MAX_SAFE_INTEGER, "offset")
    if (!offsetArg.ok) return fileError("invalid_request", offsetArg.message)
    const limitArg = parseFileInt(p["limit"], FILE_READ_DEFAULT_LIMIT, 1, FILE_READ_MAX_LIMIT, "limit")
    if (!limitArg.ok) return fileError("invalid_request", limitArg.message)
    const offset = offsetArg.value
    const limit = limitArg.value
    const target = resolveFileTarget(policy, rawPath)
    if (!target.ok) return fileError(target.code, target.message)
    const stat = statFileTarget(target.path)
    if (!stat.ok) return fileError(stat.code, stat.message)
    if (stat.stat.isDirectory()) return fileError("invalid_request", "path is a directory, not a regular file")
    if (!stat.stat.isFile()) return fileError("invalid_request", "path is not a regular file")
    const window = readTextWindow(target.path, offset, limit, {
      maxWholeFileBytes: FILE_READ_SMALL_FILE_MAX_BYTES,
      maxScanBytes: FILE_READ_MAX_SCAN_BYTES,
      maxRetainedBytes: FILE_READ_MAX_RETAINED_BYTES,
    })
    if (!window.ok) return fileError("read_failed", window.error)
    const clipped = clipUtf8(window.lines.join("\n"), FILE_READ_MAX_BYTES)
    return {
      ok: true,
      result: {
        path: rawPath,
        offset,
        limit,
        content: clipped.text,
        truncated: clipped.truncated,
        more: window.more || clipped.truncated,
        ...(window.note !== undefined ? { note: window.note } : {}),
      },
    }
  } catch (e) {
    return fileError("read_failed", `could not read file: ${errorMessage(e)}`)
  }
}

function compareFileEntries(a: FileListEntry, b: FileListEntry): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
}

/** `file.list`: roots when path is omitted, else a bounded listing of one allowed dir. */
function fileList(policy: AuthPolicy, p: Record<string, unknown>): RpcOutcome {
  try {
    const depthArg = parseFileInt(p["depth"], 1, 1, FILE_LIST_MAX_DEPTH, "depth")
    if (!depthArg.ok) return fileError("invalid_request", depthArg.message)
    const depth = depthArg.value
    const rawPath = p["path"]
    if (rawPath !== undefined && typeof rawPath !== "string") {
      return fileError("invalid_request", "path must be a string")
    }
    if (rawPath === undefined) {
      const roots = fileRoots(policy)
      if (roots.length === 0) return fileError("path_not_allowed", emptyFileRootsFailure().message)
      const sorted = [...roots].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      const entries: FileListEntry[] = sorted.slice(0, FILE_LIST_MAX_ENTRIES).map((root) => ({
        path: root,
        name: basename(root) || root,
        type: "dir",
      }))
      return { ok: true, result: { entries, truncated: sorted.length > FILE_LIST_MAX_ENTRIES } }
    }
    const target = resolveFileTarget(policy, rawPath)
    if (!target.ok) return fileError(target.code, target.message)
    const stat = statFileTarget(target.path)
    if (!stat.ok) return fileError(stat.code, stat.message)
    if (!stat.stat.isDirectory()) return fileError("invalid_request", "path is not a directory")

    const entries: FileListEntry[] = []
    let truncated = false
    const walk = (dir: string, level: number, isRoot: boolean): boolean => {
      let dirents: Dirent[]
      try {
        dirents = readdirSync(dir, { withFileTypes: true })
      } catch (e) {
        if (isRoot) throw e
        return false
      }
      dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      for (const entry of dirents) {
        if (entries.length >= FILE_LIST_MAX_ENTRIES) {
          truncated = true
          return true
        }
        const full = join(dir, entry.name)
        let st: Stats
        try {
          st = lstatSync(full)
        } catch {
          continue
        }
        let type: FileListEntry["type"]
        if (st.isSymbolicLink()) type = "symlink"
        else if (st.isDirectory()) type = "dir"
        else if (st.isFile()) type = "file"
        else type = "other"
        entries.push({
          path: full,
          name: entry.name,
          type,
          ...(type === "file" ? { size: st.size } : {}),
        })
        if (type === "dir" && level < depth) {
          if (walk(full, level + 1, false)) return true
        }
      }
      return false
    }
    walk(target.path, 1, true)
    entries.sort(compareFileEntries)
    return { ok: true, result: { entries, truncated } }
  } catch (e) {
    return fileError("read_failed", `could not list directory: ${errorMessage(e)}`)
  }
}

/** Length of the group header starting at `(` (e.g. `(?:` is 3). */
function regexGroupHeaderLength(pattern: string, open: number): number {
  if (pattern.charAt(open + 1) !== "?") return 1
  const next = pattern.charAt(open + 2)
  if (next === ":" || next === "=" || next === "!") return 3
  if (next === "<") {
    const after = pattern.charAt(open + 3)
    if (after === "=" || after === "!") return 4
    const close = pattern.indexOf(">", open + 3)
    if (close !== -1) return close - open + 1
  }
  return 2
}

/** Length of a quantifier (`*`, `+`, `?`, or `{m,n}`) at `index`, or 0. */
function regexQuantifierLength(pattern: string, index: number): number {
  const ch = pattern.charAt(index)
  if (ch === "*" || ch === "+" || ch === "?") return 1
  if (ch !== "{") return 0
  const match = /^\{\d+(?:,\d*)?\}/.exec(pattern.slice(index))
  return match === null ? 0 : match[0].length
}

/** Split a group's top-level `|` alternatives (respecting escapes/classes/nesting). */
function splitRegexAlternatives(content: string): string[] {
  const parts: string[] = []
  let start = 0
  let depth = 0
  let inClass = false
  for (let i = 0; i < content.length; i++) {
    const ch = content.charAt(i)
    if (ch === "\\") {
      i += 1
      continue
    }
    if (inClass) {
      if (ch === "]") inClass = false
      continue
    }
    if (ch === "[") {
      inClass = true
      continue
    }
    if (ch === "(") {
      depth += 1
      continue
    }
    if (ch === ")") {
      if (depth > 0) depth -= 1
      continue
    }
    if (ch === "|" && depth === 0) {
      parts.push(content.slice(start, i))
      start = i + 1
    }
  }
  parts.push(content.slice(start))
  return parts
}

/**
 * True when a quantified group's alternatives overlap by a prefix (for example
 * `(a|aa)+` or `(a|a)+`), which can backtrack exponentially even without an
 * inner quantifier. Disjoint alternatives like `(foo|bar)+` stay allowed.
 */
function hasAmbiguousRegexAlternation(content: string): boolean {
  const branches = splitRegexAlternatives(content)
  if (branches.length < 2) return false
  for (let i = 0; i < branches.length; i++) {
    const a = branches[i] ?? ""
    if (a.length === 0) return true
    for (let j = 0; j < branches.length; j++) {
      if (i === j) continue
      const b = branches[j] ?? ""
      if (b.length === 0 || b.startsWith(a)) return true
    }
  }
  return false
}

/**
 * Reject regex shapes that can block the daemon's event loop synchronously:
 * nested quantifiers (`(a+)+`, `(?:.*)*`, `((a+))+`), and quantified groups
 * with ambiguous alternation (`(a|aa)+`). Normal regex searches stay allowed;
 * matching is also bounded by `FILE_GREP_REGEX_MAX_LINE_CHARS` per line.
 */
function unsafeGrepRegex(pattern: string): string | null {
  interface Frame {
    contentStart: number
    hasQuantifier: boolean
    hasAlternation: boolean
  }
  const frames: Frame[] = []
  let inClass = false
  let i = 0
  while (i < pattern.length) {
    const ch = pattern.charAt(i)
    if (ch === "\\") {
      i += 2
      continue
    }
    if (inClass) {
      if (ch === "]") inClass = false
      i += 1
      continue
    }
    if (ch === "[") {
      inClass = true
      i += 1
      continue
    }
    if (ch === "(") {
      const header = regexGroupHeaderLength(pattern, i)
      frames.push({ contentStart: i + header, hasQuantifier: false, hasAlternation: false })
      i += header
      continue
    }
    if (ch === ")") {
      const frame = frames.pop()
      if (frame === undefined) {
        i += 1
        continue
      }
      const quantified = regexQuantifierLength(pattern, i + 1)
      if (quantified > 0 && frame.hasQuantifier) {
        return "regular expression contains nested repetition, which is not allowed"
      }
      if (quantified > 0 && frame.hasAlternation) {
        const content = pattern.slice(frame.contentStart, i)
        if (hasAmbiguousRegexAlternation(content)) {
          return "regular expression contains ambiguous alternation under repetition, which is not allowed"
        }
      }
      const parent = frames[frames.length - 1]
      if (parent !== undefined) {
        if (frame.hasQuantifier || quantified > 0) parent.hasQuantifier = true
        if (frame.hasAlternation) parent.hasAlternation = true
      }
      if (quantified > 0) {
        i += 1 + quantified
        if (pattern.charAt(i) === "?") i += 1
      } else {
        i += 1
      }
      continue
    }
    if (ch === "|") {
      const frame = frames[frames.length - 1]
      if (frame !== undefined) frame.hasAlternation = true
      i += 1
      continue
    }
    const quantified = regexQuantifierLength(pattern, i)
    if (quantified > 0) {
      const frame = frames[frames.length - 1]
      if (frame !== undefined) frame.hasQuantifier = true
      i += quantified
      if (pattern.charAt(i) === "?") i += 1
      continue
    }
    i += 1
  }
  return null
}

/** `file.grep`: bounded literal/RegExp line search inside the allowed roots. */
function fileGrep(policy: AuthPolicy, p: Record<string, unknown>): RpcOutcome {
  try {
    const rawPath = p["path"]
    if (typeof rawPath !== "string") return fileError("invalid_request", "path must be a string")
    const pattern = p["pattern"]
    if (typeof pattern !== "string") return fileError("invalid_request", "pattern must be a string")
    if (pattern.length < 1 || pattern.length > FILE_GREP_MAX_PATTERN_CHARS) {
      return fileError("invalid_request", `pattern must be 1-${FILE_GREP_MAX_PATTERN_CHARS} characters`)
    }
    const regexRaw = p["regex"]
    if (regexRaw !== undefined && typeof regexRaw !== "boolean") {
      return fileError("invalid_request", "regex must be a boolean")
    }
    const ignoreRaw = p["ignoreCase"]
    if (ignoreRaw !== undefined && typeof ignoreRaw !== "boolean") {
      return fileError("invalid_request", "ignoreCase must be a boolean")
    }
    const limitArg = parseFileInt(p["limit"], FILE_GREP_DEFAULT_LIMIT, 1, FILE_GREP_MAX_LIMIT, "limit")
    if (!limitArg.ok) return fileError("invalid_request", limitArg.message)
    const maxFilesArg = parseFileInt(p["maxFiles"], FILE_GREP_DEFAULT_MAX_FILES, 1, FILE_GREP_MAX_FILES, "maxFiles")
    if (!maxFilesArg.ok) return fileError("invalid_request", maxFilesArg.message)
    const limit = limitArg.value
    const maxFiles = maxFilesArg.value
    const ignoreCase = ignoreRaw === true

    const isRegex = regexRaw !== false
    let matchesLine: (line: string) => boolean
    if (!isRegex) {
      const needle = ignoreCase ? pattern.toLowerCase() : pattern
      matchesLine = ignoreCase
        ? (line) => line.toLowerCase().includes(needle)
        : (line) => line.includes(needle)
    } else {
      const unsafe = unsafeGrepRegex(pattern)
      if (unsafe !== null) return fileError("invalid_request", unsafe)
      let re: RegExp
      try {
        re = new RegExp(pattern, ignoreCase ? "i" : "")
      } catch (e) {
        return fileError("invalid_request", `invalid regular expression: ${errorMessage(e)}`)
      }
      matchesLine = (line) => re.test(line)
    }

    const target = resolveFileTarget(policy, rawPath)
    if (!target.ok) return fileError(target.code, target.message)
    const stat = statFileTarget(target.path)
    if (!stat.ok) return fileError(stat.code, stat.message)
    const st = stat.stat
    if (!st.isFile() && !st.isDirectory()) {
      return fileError("invalid_request", "path must be a regular file or directory")
    }

    const matches: FileGrepMatch[] = []
    let scannedFiles = 0
    let visitedFiles = 0
    let walkedEntries = 0
    let totalBytes = 0
    let truncated = false
    let stopped = false

    const scanFile = (filePath: string, size: number, direct: boolean): string | null => {
      if (stopped) return null
      if (size > FILE_GREP_MAX_FILE_BYTES) return null
      const remaining = FILE_GREP_MAX_TOTAL_BYTES - totalBytes
      if (remaining <= 0) {
        truncated = true
        stopped = true
        return null
      }
      const readLen = Math.min(size, remaining)
      let fd: number | null = null
      let buf: Buffer
      try {
        fd = openSync(filePath, "r")
        const raw = Buffer.allocUnsafe(Math.max(1, readLen))
        let offset = 0
        while (offset < readLen) {
          const n = readSync(fd, raw, offset, readLen - offset, offset)
          if (n <= 0) break
          offset += n
        }
        buf = raw.subarray(0, offset)
      } catch (e) {
        if (direct) return errorMessage(e)
        return null
      } finally {
        if (fd !== null) {
          try {
            closeSync(fd)
          } catch {
            // best-effort
          }
        }
      }
      totalBytes += buf.length
      const sniffLen = Math.min(FILE_GREP_BINARY_SNIFF_BYTES, buf.length)
      for (let i = 0; i < sniffLen; i++) {
        if (buf[i] === 0) return null
      }
      scannedFiles += 1
      const partial = size > readLen
      const lines = buf.toString("utf8").split("\n")
      for (let i = 0; i < lines.length; i++) {
        if (stopped) break
        const rawLine = lines[i] ?? ""
        let line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
        if (isRegex && line.length > FILE_GREP_REGEX_MAX_LINE_CHARS) {
          line = line.slice(0, FILE_GREP_REGEX_MAX_LINE_CHARS)
          truncated = true
        }
        if (!matchesLine(line)) continue
        matches.push({
          path: filePath,
          line: i + 1,
          text: line.length > FILE_GREP_MAX_LINE_CHARS ? line.slice(0, FILE_GREP_MAX_LINE_CHARS) : line,
        })
        if (matches.length >= limit) {
          truncated = true
          stopped = true
          break
        }
      }
      if (partial && !stopped) {
        truncated = true
        stopped = true
      }
      return null
    }

    const walkDir = (dir: string, isRoot: boolean, depth: number): void => {
      if (stopped) return
      let dirents: Dirent[]
      try {
        dirents = readdirSync(dir, { withFileTypes: true })
      } catch (e) {
        if (isRoot) throw e
        return
      }
      dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      for (const entry of dirents) {
        if (stopped) return
        if (entry.name === ".git" || entry.name === "node_modules") continue
        if (walkedEntries >= FILE_GREP_MAX_WALK_ENTRIES) {
          truncated = true
          stopped = true
          return
        }
        walkedEntries += 1
        const full = join(dir, entry.name)
        let lst: Stats
        try {
          lst = lstatSync(full)
        } catch {
          continue
        }
        if (lst.isSymbolicLink()) continue
        if (lst.isDirectory()) {
          if (depth >= FILE_GREP_MAX_DEPTH) {
            truncated = true
            continue
          }
          walkDir(full, false, depth + 1)
          continue
        }
        if (!lst.isFile()) continue
        if (visitedFiles >= maxFiles) {
          truncated = true
          stopped = true
          return
        }
        visitedFiles += 1
        if (lst.size > FILE_GREP_MAX_FILE_BYTES) continue
        scanFile(full, lst.size, false)
      }
    }

    if (st.isFile()) {
      const error = scanFile(target.path, st.size, true)
      if (error !== null) return fileError("read_failed", `could not read file: ${error}`)
    } else {
      walkDir(target.path, true, 0)
    }
    return { ok: true, result: { matches, scannedFiles, truncated } }
  } catch (e) {
    return fileError("read_failed", `search failed: ${errorMessage(e)}`)
  }
}

/** Project a discovery result into the cloud's `DaemonFacts` (no pid/socket/tcp). */
export function factsFromDiscovery(discovery: DiscoveryResult): DaemonFacts {
  if (!discovery.ok) {
    return { state: discovery.state === "stopped" ? "stopped" : "unreachable" }
  }
  const info = discovery.discovery.info
  return {
    state: "running",
    version: info.version,
    instanceId: info.instance?.instanceId,
    startedAt: info.startedAt,
    persistent: info.persistent,
    shellCount: info.shells,
  }
}
