import { abortableSleep, haveSetsid, killProcessTree } from "../processUtil.ts"
import type {
  BackgroundTaskEvent,
  BackgroundTaskInfo,
  BackgroundTaskStatus,
  JobReport,
  RunCommandResult,
} from "./types.ts"
import { componentLogger } from "../log.ts"
import { errorMessage } from "../../core/util.ts"

const log = componentLogger("agent.tools")

// ---- Hidden shell (shell_background) -----------------------------------------

const clampTimeoutS = (s: number): number => Math.min(Math.max(s, 1), 1800)

/** A background job's own lifetime cap (seconds). */
const JOB_TIMEOUT_S = 1800
/** A background subagent task's own lifetime cap (milliseconds). */
const SUBAGENT_TIMEOUT_MS = 10 * 60 * 1000

/** Output kept per background job (head+tail; a chatty daemon must not eat RAM). */
const JOB_OUTPUT_LIMIT = 128_000
/** Trim hysteresis: only re-trim once the buffer grows past this. */
const JOB_OUTPUT_TRIM_AT = JOB_OUTPUT_LIMIT * 2
/** Most background jobs alive at once (oldest reaped). */
const MAX_JOBS = 32
/** Finished jobs kept for polling/meta before age-out. */
const FINISHED_JOB_TTL_MS = 10 * 60 * 1000
/** Bound a task title/command shown in UI/meta. */
const TASK_TITLE_MAX = 200

interface Job {
  id: number
  kind: "shell" | "subagent"
  command: string
  output: string
  exitCode: number | null
  running: boolean
  timedOut: boolean
  /** How many chars of output were already reported to the model. */
  reported: number
  done: Promise<void>
  /** Process-tree killer / child-task abort (null once the process exited). */
  kill: (() => void) | null
  /**
   * The chat session that started this job (ToolContext.jobScope). Lets `/clear`
   * drop only the clearing tab's jobs instead of every tab's — the map itself is
   * process-global. Undefined for jobs started without a scope.
   */
  owner?: string
  /** Subagent task metadata (kind === "subagent"). */
  agent?: string
  description?: string
  startedAt: number
  finishedAt?: number
  status: BackgroundTaskStatus
  /** Killed/cleared deliberately: never emit a completion wakeup. */
  killed: boolean
}

let nextJobId = 1
const jobs = new Map<number, Job>()
const taskListeners = new Set<(event: BackgroundTaskEvent) => void>()

function trimJobOutput(j: Job): void {
  if (j.output.length <= JOB_OUTPUT_LIMIT) return
  const half = JOB_OUTPUT_LIMIT / 2
  j.output =
    j.output.slice(0, half) +
    `\n…[${j.output.length - JOB_OUTPUT_LIMIT} chars trimmed]…\n` +
    j.output.slice(j.output.length - half)
  if (j.reported > j.output.length) j.reported = 0 // offsets are void after a trim
}

/** Kill a job's process tree / abort its child task if still running. */
function killJobTree(j: Job): void {
  if (!j.running) return
  try {
    j.kill?.()
  } catch {
    // already exited
  }
}

function taskInfo(j: Job): BackgroundTaskInfo {
  const title = j.kind === "subagent" ? j.description ?? j.command : j.command
  return {
    id: j.id,
    kind: j.kind,
    title: title.length > TASK_TITLE_MAX ? `${title.slice(0, TASK_TITLE_MAX)}…` : title,
    status: j.status,
    startedAt: j.startedAt,
    ...(j.finishedAt !== undefined ? { finishedAt: j.finishedAt } : {}),
    ...(j.kind === "shell" ? { exitCode: j.exitCode } : {}),
    ...(j.owner !== undefined ? { owner: j.owner } : {}),
    ...(j.agent !== undefined ? { agent: j.agent } : {}),
    ...(j.description !== undefined ? { description: j.description.slice(0, TASK_TITLE_MAX) } : {}),
  }
}

/** A live background job, as reported to the UI / context block. */
export interface ActiveJobInfo {
  id: number
  command: string
  kind?: "shell" | "subagent"
  /** Owning chat session (undefined for unscoped/global jobs). */
  owner?: string
}

/** Bounded task summaries for ChatMeta / the Cloud task panel. */
export function listBackgroundTasks(owner?: string, limit = 20): BackgroundTaskInfo[] {
  pruneFinishedJobs()
  const out: Job[] = []
  for (const j of jobs.values()) {
    if (owner !== undefined && j.owner !== owner) continue
    out.push(j)
  }
  out.sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1
    const at = a.finishedAt ?? a.startedAt
    const bt = b.finishedAt ?? b.startedAt
    if (at !== bt) return bt - at
    return b.id - a.id
  })
  return out.slice(0, Math.max(0, limit)).map(taskInfo)
}

/** Running background subagent task count for one owner (fan-out cap). */
export function countRunningSubagentTasks(owner?: string): number {
  let n = 0
  for (const j of jobs.values()) {
    if (!j.running || j.kind !== "subagent") continue
    if (owner !== undefined && j.owner !== owner) continue
    n++
  }
  return n
}

/** One background task's summary; null when expired/unknown. */
export function getBackgroundTask(id: number): BackgroundTaskInfo | null {
  const j = jobs.get(id)
  return j === undefined ? null : taskInfo(j)
}

/**
 * Subscribe to background-task completions (shell jobs and subagent tasks).
 * The chat session listens so a finished task can wake/report into the chat.
 * Listener errors are contained; returns the unsubscribe function.
 */
export function subscribeBackgroundTasks(listener: (event: BackgroundTaskEvent) => void): () => void {
  taskListeners.add(listener)
  return () => {
    taskListeners.delete(listener)
  }
}

function emitFinished(j: Job): void {
  if (j.killed) return
  const event: BackgroundTaskEvent = {
    type: "finished",
    task: taskInfo(j),
    output: j.output,
    timedOut: j.timedOut,
  }
  for (const listener of taskListeners) {
    try {
      listener(event)
    } catch (e) {
      log.debug("background task listener failed", { err: e, id: j.id })
    }
  }
}

function pruneFinishedJobs(): void {
  const cutoff = Date.now() - FINISHED_JOB_TTL_MS
  for (const [id, j] of jobs) {
    if (!j.running && (j.finishedAt ?? j.startedAt) < cutoff) jobs.delete(id)
  }
}

function reapOldJobs(): void {
  pruneFinishedJobs()
  while (jobs.size > MAX_JOBS) {
    const oldest = jobs.keys().next().value
    if (oldest === undefined) break
    const j = jobs.get(oldest)
    // Kill before forgetting: otherwise the process runs on (up to its 1800s
    // cap) with no id left to stop it.
    if (j !== undefined) {
      j.killed = true
      killJobTree(j)
    }
    jobs.delete(oldest)
  }
}

/**
 * Kill and forget background jobs. The chat calls this on `/clear` with its own
 * `owner` so a fresh session cannot inherit stale, unkillable jobs without
 * touching other tabs' jobs. Omitting `owner` clears every job (tests / global
 * teardown). Returns how many running jobs were stopped.
 */
export function clearJobs(owner?: string): number {
  let killed = 0
  for (const [id, j] of jobs) {
    if (owner !== undefined && j.owner !== owner) continue
    if (j.running) {
      j.killed = true
      killJobTree(j)
      killed++
    }
    jobs.delete(id)
  }
  if (owner === undefined) jobs.clear()
  return killed
}

/**
 * Enumerate the background jobs that are STILL RUNNING, newest-first. `owner`
 * narrows to one chat session (the status-bar jobs chip + the per-generation
 * context line use the tab's `jobScope`); omitted = every live job. Read-only
 * and cheap — never throws (docs/agent.md "Background-job visibility").
 */
export function activeJobs(owner?: string): ActiveJobInfo[] {
  const out: ActiveJobInfo[] = []
  for (const j of jobs.values()) {
    if (!j.running) continue
    if (owner !== undefined && j.owner !== owner) continue
    out.push({
      id: j.id,
      command: j.kind === "subagent" ? j.command : j.command,
      kind: j.kind,
      ...(j.owner !== undefined ? { owner: j.owner } : {}),
    })
  }
  return out.reverse()
}

/** Cancelled/failed hidden-command drain (shared by foreground + detached). */
async function drainPumps(
  pOut: Promise<void>,
  pErr: Promise<void>,
  readers: Array<{ cancel(reason?: unknown): Promise<void> }>,
  state: { timedOut: boolean; aborted: boolean },
): Promise<void> {
  const drained = await Promise.race([
    Promise.all([pOut, pErr]).then(() => true),
    Bun.sleep(150).then(() => false),
  ])
  if (drained) return
  // Visibility for the drain race losing (docs/logging.md): the command is
  // deliberately NOT logged — a hidden command can embed a secret and the
  // logger only redacts known secret shapes. timedOut/aborted name the cause.
  log.warn("hidden command force-drained", { timedOut: state.timedOut, aborted: state.aborted })
  // A straggler still holds a pipe (no setsid): cancel through each pump's
  // reader. Directly cancelling the stream rejects when it is locked (the
  // pump holds the lock) — an unhandled rejection that crashed the daemon —
  // so cancel the reader instead and never let a rejection escape.
  for (const reader of readers) void reader.cancel().catch((e: unknown) => {
    log.debug("background job reader cancel failed", { err: e })
  })
  // Bounded: even a reader that refuses to settle must not hang the call.
  await Promise.race([Promise.all([pOut, pErr]), Bun.sleep(150)])
}

function createShellJob(opts: {
  id: number
  command: string
  owner?: string
  output?: string
  kill: (() => void) | null
  startedAt?: number
}): Job {
  return {
    id: opts.id,
    kind: "shell",
    command: opts.command,
    output: opts.output ?? "",
    exitCode: null,
    running: true,
    timedOut: false,
    reported: 0,
    done: Promise.resolve(),
    kill: opts.kill,
    owner: opts.owner,
    startedAt: opts.startedAt ?? Date.now(),
    status: "running",
    killed: false,
  }
}

/**
 * Run one command in a hidden `bash -lc` process (spawned in its own session
 * when setsid is available, so a kill takes the whole tree with it).
 * stdout+stderr merge in arrival order. The child is killed on timeout AND on
 * abort signal (Esc). `stdinData` is written to the child's stdin and closed
 * (the sudo retry feeds the password this way — never logged anywhere).
 *
 * Optional `onForeground` exposes a `detach()` handle: a foreground shell call
 * can be moved to the background (Ctrl+B) without killing the process. The
 * promise then resolves early with `{ detached: true, jobId }`, the process
 * keeps running in the background-job registry, and its completion fires the
 * normal background-task notification.
 */
export async function runHiddenCommand(opts: {
  command: string
  cwd?: string | null
  timeoutS?: number
  signal?: AbortSignal
  env?: Record<string, string>
  stdinData?: string
  /** Owning chat session, for detached foreground jobs (Ctrl+B). */
  owner?: string
  /** Receives a kill-the-tree closure (background jobs store it for `kill`). */
  onSpawnKill?: (kill: () => void) => void
  /**
   * Exposes a detach handle for a running foreground command. The caller must
   * clear its tracking when this call settles (normal result or detached).
   */
  onForeground?: (handle: { detach: () => number | null; command: string }) => void
  /**
   * Live output sink. When provided, decoded chunks stream here as they arrive
   * (stdout+stderr, arrival order) and are NOT accumulated in memory; the
   * returned `output` is empty. Background jobs use this so polls see output
   * before exit and the buffer stays bounded.
   */
  onOutput?: (text: string) => void
}): Promise<RunCommandResult> {
  const timeoutMs = clampTimeoutS(opts.timeoutS ?? 120) * 1000
  let timedOut = false
  let aborted = false
  let killRequested = false
  let exited = false
  let detached = false
  let detachedJob: Job | null = null
  const env = { ...process.env, ...(opts.env ?? {}) }
  delete env["SENSUS_ACTIVE"] // the hidden shell is not the sensus pane
  const useSetsid = haveSetsid()
  const proc = Bun.spawn(useSetsid ? ["setsid", "bash", "-lc", opts.command] : ["bash", "-lc", opts.command], {
    cwd: opts.cwd && opts.cwd.length > 0 ? opts.cwd : undefined,
    env,
    stdout: "pipe",
    stderr: "pipe",
    stdin: opts.stdinData !== undefined ? "pipe" : "ignore",
  })
  if (opts.stdinData !== undefined) {
    try {
      proc.stdin?.write(opts.stdinData)
      proc.stdin?.end()
    } catch {
      // child died before we could feed stdin — the exit explains it
    }
  }
  const chunks: string[] = []
  const sink = opts.onOutput
  // The pump owns each reader so the drain timeout below can cancel through it.
  // Cancelling the *stream* while a reader is mid-read throws a rejection
  // ("Cannot cancel a locked ReadableStream"); `reader.cancel()` is the legal
  // door and resolves the pending read so the pump settles.
  const readers: Array<{ cancel(reason?: unknown): Promise<void> }> = []
  const pump = async (s: unknown, err: boolean): Promise<void> => {
    if (!s) return
    const dec = new TextDecoder()
    const reader = (s as ReadableStream<Uint8Array>).getReader()
    readers.push(reader)
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const text = dec.decode(value, { stream: true })
        if (sink !== undefined) sink(text)
        else if (detachedJob !== null) {
          detachedJob.output += text
          if (detachedJob.output.length > JOB_OUTPUT_TRIM_AT) trimJobOutput(detachedJob)
        } else chunks.push((err ? "\u0001" : "") + text)
      }
    } catch {
      // stream died (kill/cancel) — keep what arrived
    }
  }
  const pOut = pump(proc.stdout, false)
  const pErr = pump(proc.stderr, true)

  let fgTimer: ReturnType<typeof setTimeout> | null = null
  let bgTimer: ReturnType<typeof setTimeout> | null = null
  const kill = (why: "timeout" | "abort"): void => {
    killRequested = true
    if (why === "timeout") timedOut = true
    else aborted = true
    log.debug("hidden command killed", { why })
    killProcessTree(proc, false)
    setTimeout(() => killProcessTree(proc, true), 2000)
  }
  opts.onSpawnKill?.(() => {
    killRequested = true
    killProcessTree(proc, false)
  })
  fgTimer = setTimeout(() => kill("timeout"), timeoutMs)
  fgTimer.unref?.()
  const onAbort = (): void => kill("abort")
  if (opts.signal !== undefined) {
    if (opts.signal.aborted) onAbort()
    else opts.signal.addEventListener("abort", onAbort, { once: true })
  }

  let detachResolve: (() => void) | null = null
  const detachDone: { resolve: (() => void) | null } = { resolve: null }
  const detachPromise = new Promise<void>((resolve) => {
    detachResolve = resolve
  })

  const stripMarkers = (text: string): string => text.replace(/\u0001/g, "")

  const detach = (): number | null => {
    if (detached || exited || killRequested) return null
    // Streaming-sink callers (background jobs) have no foreground buffer to
    // convert; only plain foreground calls can be detached.
    if (sink !== undefined) return null
    detached = true
    if (fgTimer !== null) {
      clearTimeout(fgTimer)
      fgTimer = null
    }
    opts.signal?.removeEventListener("abort", onAbort)
    const j = createShellJob({
      id: nextJobId++,
      command: opts.command,
      owner: opts.owner,
      output: stripMarkers(chunks.join("")),
      kill: () => {
        killRequested = true
        killProcessTree(proc, false)
      },
    })
    chunks.length = 0
    detachedJob = j
    j.done = new Promise<void>((resolveDone) => {
      detachDone.resolve = resolveDone
    })
    jobs.set(j.id, j)
    reapOldJobs()
    // A detached foreground command becomes a normal background job: its own
    // 1800s cap applies instead of the foreground timeout_s.
    bgTimer = setTimeout(() => {
      j.timedOut = true
      killRequested = true
      killProcessTree(proc, false)
      setTimeout(() => killProcessTree(proc, true), 2000)
    }, JOB_TIMEOUT_S * 1000)
    bgTimer.unref?.()
    detachResolve?.()
    return j.id
  }

  if (opts.onForeground !== undefined) {
    opts.onForeground({ detach, command: opts.command })
  }

  const first = await Promise.race([
    proc.exited.then((code) => ({ kind: "exit" as const, code })),
    detachPromise.then(() => ({ kind: "detach" as const })),
  ])

  if (first.kind === "detach") {
    // The assignment happens inside detach(), which TS's control-flow analysis
    // cannot see through the callback.
    const j = detachedJob as Job | null
    // Finish the process in the background; the foreground caller already got
    // its "moved to background job #id" result.
    void (async () => {
      let code: number | null = null
      try {
        code = await proc.exited
      } catch {
        code = null
      }
      exited = true
      if (bgTimer !== null) clearTimeout(bgTimer)
      await drainPumps(pOut, pErr, readers, { timedOut: j?.timedOut ?? false, aborted: false })
      if (j === null) return
      if (j.killed) {
        detachDone.resolve?.()
        return
      }
      j.exitCode = j.timedOut ? null : code
      j.status = j.timedOut ? "timedout" : code === 0 ? "done" : "error"
      trimJobOutput(j)
      j.running = false
      j.finishedAt = Date.now()
      emitFinished(j)
      detachDone.resolve?.()
    })()
    return { exitCode: null, output: "", timedOut: false, aborted: false, jobId: j?.id, detached: true }
  }

  const code = first.code
  exited = true
  if (fgTimer !== null) clearTimeout(fgTimer)
  opts.signal?.removeEventListener("abort", onAbort)
  await drainPumps(pOut, pErr, readers, { timedOut, aborted })
  // Arrival-order merge: drop the stderr marker used to tag out-of-order chunks.
  // In streaming mode the caller consumed each chunk directly; nothing to join.
  const output = sink !== undefined ? "" : chunks.map((c) => (c.startsWith("\u0001") ? c.slice(1) : c)).join("")
  return { exitCode: timedOut || aborted ? null : code, output, timedOut, aborted }
}

/**
 * shell_background `background: true`: start detached, return a job id at
 * once. The job's output accumulates (capped) until the process exits; the
 * model polls with `job: <id>`. Deliberately NOT tied to the generation's
 * abort signal — a background job outlives the reply that started it (Esc
 * kills the conversation turn, not the daemon); `kill` is the off switch.
 * Completion also fires the background-task event so the chat can be notified.
 */
export async function startBackgroundJob(opts: {
  command: string
  cwd?: string | null
  env?: Record<string, string>
  stdinData?: string
  /** Owning chat session (ToolContext.jobScope) for per-session `/clear`. */
  owner?: string
}): Promise<number> {
  const id = nextJobId++
  const j = createShellJob({ id, command: opts.command, owner: opts.owner, kill: null })
  jobs.set(id, j)
  reapOldJobs()
  const run = (async (): Promise<void> => {
    try {
      const r = await runHiddenCommand({
        ...opts,
        owner: opts.owner,
        timeoutS: JOB_TIMEOUT_S,
        onSpawnKill: (fn) => {
          j.kill = fn
        },
        // Stream output in incrementally, capping the buffer as it grows, so
        // polls see new output during the run instead of only after exit.
        onOutput: (text) => {
          j.output += text
          if (j.output.length > JOB_OUTPUT_TRIM_AT) trimJobOutput(j)
        },
      })
      j.exitCode = r.exitCode
      j.timedOut = r.timedOut
      if (!j.killed) {
        j.status = j.timedOut ? "timedout" : r.exitCode === 0 ? "done" : "error"
      }
    } catch (e) {
      // spawn failure / unexpected error — surface as a finished job, never a
      // rejected `done` (checkBackgroundJob awaits it).
      j.exitCode = null
      if (!j.killed) {
        j.status = "error"
        j.output += `${j.output.length > 0 ? "\n" : ""}${errorMessage(e)}`
      }
    } finally {
      if (!j.killed) {
        trimJobOutput(j)
        j.running = false
        j.finishedAt = Date.now()
        emitFinished(j)
      }
    }
  })()
  j.done = run
  return id
}

/**
 * Start one read-only background subagent child task. `run` receives an abort
 * signal and resolves the child's final answer text; the task result is stored
 * in the bounded job buffer and completion fires the background-task event.
 */
export function startBackgroundSubagentJob(opts: {
  owner?: string
  agent: string
  description: string
  run: (signal: AbortSignal) => Promise<string>
  timeoutMs?: number
}): number {
  const id = nextJobId++
  const ac = new AbortController()
  const j: Job = {
    id,
    kind: "subagent",
    command: `${opts.agent}: ${opts.description}`,
    output: "",
    exitCode: null,
    running: true,
    timedOut: false,
    reported: 0,
    done: Promise.resolve(),
    kill: () => ac.abort(),
    owner: opts.owner,
    agent: opts.agent,
    description: opts.description,
    startedAt: Date.now(),
    status: "running",
    killed: false,
  }
  jobs.set(id, j)
  reapOldJobs()
  const timeoutMs = Math.max(1000, opts.timeoutMs ?? SUBAGENT_TIMEOUT_MS)
  let timer: ReturnType<typeof setTimeout> | null = null
  const run = (async (): Promise<void> => {
    try {
      const task = opts.run(ac.signal).then(
        (text) => ({ kind: "ok" as const, text }),
        (e: unknown) => ({ kind: "error" as const, text: `background task failed: ${errorMessage(e)}` }),
      )
      const timeout = new Promise<{ kind: "timeout" }>((resolve) => {
        timer = setTimeout(() => {
          j.timedOut = true
          ac.abort()
          resolve({ kind: "timeout" })
        }, timeoutMs)
        timer.unref?.()
      })
      const outcome = await Promise.race([task, timeout])
      if (j.killed) return
      if (outcome.kind === "timeout") {
        j.status = "timedout"
        if (j.output.length === 0) j.output = "(timed out — background task stopped)"
      } else if (outcome.kind === "error") {
        j.status = "error"
        j.exitCode = null
        j.output = outcome.text
      } else {
        j.output = outcome.text
        j.exitCode = 0
        j.status = "done"
      }
    } catch (e) {
      if (!j.killed) {
        j.status = "error"
        j.exitCode = null
        j.output = `background task failed: ${errorMessage(e)}`
      }
    } finally {
      if (timer !== null) clearTimeout(timer)
      if (!j.killed) {
        trimJobOutput(j)
        j.running = false
        j.finishedAt = Date.now()
        emitFinished(j)
      }
    }
  })()
  j.done = run
  return id
}

/** Poll one background job: status + output since the last poll. */
export async function checkBackgroundJob(
  jobId: number,
  opts: { wait?: boolean; timeoutS?: number; signal?: AbortSignal } = {},
): Promise<JobReport> {
  const j = jobs.get(jobId)
  if (j === undefined) return { ok: false, error: `no such job #${jobId} (expired or finished long ago)` }
  if (opts.wait === true) {
    const requested = numOr(opts.timeoutS, 120)
    // A wait can never outlive the job itself (its own 1800s cap), and Esc
    // aborts it promptly instead of blocking the turn.
    const budget = Math.min(Math.max(1, requested), JOB_TIMEOUT_S) * 1000
    const signal = opts.signal ?? new AbortController().signal
    await Promise.race([j.done, abortableSleep(budget, signal)])
  }
  const fresh = j.output.slice(j.reported)
  j.reported = j.output.length
  trimJobOutput(j)
  return {
    ok: true,
    running: j.running,
    exitCode: j.exitCode,
    timedOut: j.timedOut,
    output: fresh,
  }
}

function numOr(v: number | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback
}

/**
 * Kill a background job's process group / child task and forget it (the
 * explicit off switch).
 */
export function killBackgroundJob(jobId: number): { ok: boolean; error?: string } {
  const j = jobs.get(jobId)
  if (j === undefined) return { ok: false, error: `no such job #${jobId}` }
  j.killed = true
  killJobTree(j)
  jobs.delete(jobId)
  return { ok: true }
}

/**
 * Model-facing text for a shell_background result. UNCAPPED — the tool boundary
 * (`capToolExecution`) applies the `tool_output` limits with a tail bias.
 */
export function runCommandResultText(r: RunCommandResult): string {
  const notes: string[] = []
  if (r.timedOut) notes.push("(timed out — process killed)")
  if (r.aborted) notes.push("(aborted by user — process killed)")
  const exit = r.exitCode === null ? "exit ? (killed)" : `exit ${r.exitCode}`
  const body = r.output.length === 0 ? "(no output)" : r.output
  return [notes.length > 0 ? `${exit} ${notes.join(" ")}` : exit, body].join("\n")
}
