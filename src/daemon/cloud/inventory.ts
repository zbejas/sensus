/**
 * Read-only host inventory for the `host.inventory` cloud op (docs/auth.md
 * "Host inventory"). Everything here is fixed-argv, shell-free, and bounded:
 * no user input reaches a command, no sudo, no writes, a 2.5 s timeout and
 * 64 KiB cap per command (the child is killed), capped lists, and an overall
 * response cap. Only normalized fields are returned: never raw config,
 * raw labels, raw command stderr, or process environment.
 */

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs"
import { lookup } from "node:dns/promises"
import { networkInterfaces as osNetworkInterfaces, type NetworkInterfaceInfo } from "node:os"
import { isRecord } from "../../core/util.ts"

export type InventoryStatus = "ok" | "unavailable" | "permission_denied" | "timeout" | "truncated"

export const INVENTORY_COMMAND_TIMEOUT_MS = 2500
export const INVENTORY_COMMAND_MAX_BYTES = 64 * 1024
export const INVENTORY_DNS_TIMEOUT_MS = 2000
export const INVENTORY_RESPONSE_MAX_BYTES = 256 * 1024
export const INVENTORY_MAX_CONFIG_BYTES = 64 * 1024
export const INVENTORY_MAX_HOSTNAMES = 50
export const INVENTORY_MAX_DNS_LOOKUPS = 20
export const INVENTORY_MAX_DNS_ADDRESSES = 20
export const INVENTORY_MAX_INTERFACES = 32
export const INVENTORY_MAX_INTERFACE_ADDRESSES = 16
export const INVENTORY_MAX_PUBLIC_ADDRESSES = 50
export const INVENTORY_MAX_PORTS = 100
export const INVENTORY_MAX_FIREWALL_RULES = 200
export const INVENTORY_MAX_CONTAINERS = 50
export const INVENTORY_MAX_STACKS = 50
export const INVENTORY_MAX_IMAGES = 50

/** Fixed Traefik config locations read for served-hostname rules. */
export const TRAEFIK_CONFIG_PATHS = [
  "/etc/traefik/traefik.yml",
  "/etc/traefik/traefik.yaml",
  "/etc/traefik/traefik.toml",
  "/etc/traefik/dynamic.yml",
  "/etc/traefik/dynamic.yaml",
  "/etc/traefik/dynamic.toml",
  "/etc/traefik/config.yml",
  "/etc/traefik/config.yaml",
  "/etc/traefik/rules.yml",
  "/etc/traefik/rules.yaml",
  "/etc/traefik/conf.d/dynamic.yml",
  "/etc/traefik/conf.d/dynamic.yaml",
  "/etc/traefik/conf.d/dynamic.toml",
] as const

/** Minimal deterministic environment handed to bounded read-only commands. */
export const INVENTORY_SAFE_ENV: Readonly<Record<string, string>> = Object.freeze({
  PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  LANG: "C",
  LC_ALL: "C",
})

export interface InventoryCommandRequest {
  readonly argv: readonly string[]
  readonly timeoutMs: number
  readonly maxBytes: number
}

export interface InventoryCommandResult {
  readonly status: InventoryStatus
  readonly stdout: string
}

export interface InventoryCommandRunner {
  run(request: InventoryCommandRequest): Promise<InventoryCommandResult>
}

export interface InventoryFileResult {
  readonly status: "ok" | "unavailable" | "permission_denied" | "truncated"
  readonly content: string
}

export type InventoryFileReader = (path: string) => InventoryFileResult
export type InventoryDnsResolver = (hostname: string) => Promise<string[]>

export interface CollectInventoryOptions {
  /** Test seam: fake fixed-command runner. */
  runner?: InventoryCommandRunner
  /** Test seam: reads one of the fixed TRAEFIK_CONFIG_PATHS. */
  readConfigFile?: InventoryFileReader
  /** Test seam: network interface enumeration. */
  networkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>
  /** Test seam: DNS resolver. */
  resolveHost?: InventoryDnsResolver
  now?: () => number
  commandTimeoutMs?: number
  dnsTimeoutMs?: number
}

export interface ListeningPort {
  protocol: string
  address: string
  port: number
}

export interface FirewallOpening {
  tool: "ufw" | "nft" | "iptables"
  action: "allow"
  protocol?: string
  port?: string
  source?: string
  direction?: string
  chain?: string
}

export interface ContainerSummary {
  id: string
  name: string
  image: string
  state: string
  status: string
}

export interface StackSummary {
  name: string
  status: string
}

export interface ImageSummary {
  repository: string
  tag: string
  id: string
  size: string
  created?: string
}

export interface NetworkInterfaceSummary {
  name: string
  addresses: Array<{ address: string; family: "IPv4" | "IPv6"; scope: string }>
}

export interface DnsResolution {
  hostname: string
  status: "ok" | "unavailable" | "timeout"
  addresses: string[]
}

export interface HostInventory {
  version: 1
  generatedAt: number
  truncated: boolean
  hostnames: { status: InventoryStatus; items: string[] }
  network: {
    status: InventoryStatus
    interfaces: NetworkInterfaceSummary[]
    publicAddresses: string[]
    dns: DnsResolution[]
  }
  ports: { status: InventoryStatus; items: ListeningPort[] }
  firewall: { status: InventoryStatus; items: FirewallOpening[] }
  containers: {
    status: InventoryStatus
    containers: ContainerSummary[]
    stacks: StackSummary[]
    images: ImageSummary[]
  }
}

// ---- sanitizers -------------------------------------------------------------

function cleanField(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return ""
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, maxChars)
}

function cleanAllowed(value: unknown, allowed: RegExp, maxChars: number): string {
  const clean = cleanField(value, maxChars)
  return clean.length > 0 && allowed.test(clean) ? clean : ""
}

function errnoCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error["code"] === "string" ? error["code"] : undefined
}

function textField(value: unknown, maxChars: number): string {
  return cleanField(value, maxChars)
}

function objectField(record: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (Object.hasOwn(record, key)) return record[key]
  }
  return undefined
}

function stringField(record: Record<string, unknown>, keys: readonly string[], maxChars: number): string {
  return textField(objectField(record, keys), maxChars)
}

// ---- default command runner -------------------------------------------------

const PERMISSION_RE = /permission denied|operation not permitted|must be root|need to be root|requires root|access denied/i

function classifySpawnError(error: unknown): InventoryStatus {
  const code = errnoCode(error)
  if (code === "EACCES" || code === "EPERM") return "permission_denied"
  return "unavailable"
}

async function readBounded(
  stream: ReadableStream<Uint8Array> | null | undefined,
  maxBytes: number,
  onOverflow?: () => void,
  signal?: AbortSignal,
): Promise<{ text: string; truncated: boolean }> {
  if (stream === null || stream === undefined) return { text: "", truncated: false }
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  let cancelled = false
  const cancelReader = (): void => {
    if (cancelled) return
    cancelled = true
    try {
      const pending = reader.cancel()
      if (typeof pending?.catch === "function") void pending.catch(() => {})
    } catch {
      // stream already closing
    }
  }
  const abortCleanups: Array<() => void> = []
  const abortPromise =
    signal === undefined
      ? null
      : new Promise<"aborted">((resolve) => {
          const onAbort = (): void => resolve("aborted")
          if (signal.aborted) {
            onAbort()
            return
          }
          signal.addEventListener("abort", onAbort, { once: true })
          abortCleanups.push(() => signal.removeEventListener("abort", onAbort))
        })
  try {
    for (;;) {
      if (signal?.aborted === true) break
      const next =
        abortPromise === null ? await reader.read() : await Promise.race([reader.read(), abortPromise])
      if (next === "aborted") {
        cancelReader()
        break
      }
      if (next.done) break
      const value = next.value
      if (value === undefined || value.byteLength === 0) continue
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining))
          total += remaining
        }
        truncated = true
        onOverflow?.()
        cancelReader()
        break
      }
      chunks.push(value)
      total += value.byteLength
    }
  } catch {
    // A killed child's stream can error; partial bytes are still bounded.
  } finally {
    for (const cleanup of abortCleanups) cleanup()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { text: new TextDecoder().decode(merged), truncated }
}

/** The real runner: fixed argv, no shell, sanitized env, bounded read, kill. */
export const realInventoryRunner: InventoryCommandRunner = {
  async run(request: InventoryCommandRequest): Promise<InventoryCommandResult> {
    let proc: ReturnType<typeof Bun.spawn>
    try {
      proc = Bun.spawn([...request.argv], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...INVENTORY_SAFE_ENV },
        // New session/process group so a timeout can kill any helper children
        // the fixed command spawned (a shell-free command is still no guarantee:
        // docker/ufw may exec helpers).
        detached: true,
      })
    } catch (error) {
      return { status: classifySpawnError(error), stdout: "" }
    }
    let timedOut = false
    let overflowed = false
    // Abort/cancel the pipe readers as well as killing the child: a killed
    // parent can leave a descendant holding the stdout/stderr pipe open, and
    // waiting for EOF would then hang past the timeout/overflow bound.
    const abort = new AbortController()
    const kill = (): void => {
      try {
        process.kill(-proc.pid, "SIGKILL")
      } catch {
        try {
          proc.kill("SIGKILL")
        } catch {
          // already gone
        }
      }
      try {
        abort.abort()
      } catch {
        // already aborted
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, request.timeoutMs)
    timer.unref?.()
    try {
      const [stdoutResult, stderrResult] = await Promise.all([
        readBounded(
          proc.stdout as ReadableStream<Uint8Array> | undefined,
          request.maxBytes,
          () => {
            overflowed = true
            kill()
          },
          abort.signal,
        ),
        readBounded(proc.stderr as ReadableStream<Uint8Array> | undefined, 4096, undefined, abort.signal),
      ])
      const exitCode = await proc.exited
      if (timedOut) return { status: "timeout", stdout: "" }
      if (overflowed || stdoutResult.truncated) return { status: "truncated", stdout: stdoutResult.text }
      if (exitCode === 0) return { status: "ok", stdout: stdoutResult.text }
      if (PERMISSION_RE.test(stderrResult.text)) return { status: "permission_denied", stdout: "" }
      return { status: "unavailable", stdout: "" }
    } catch (error) {
      return { status: classifySpawnError(error), stdout: "" }
    } finally {
      clearTimeout(timer)
    }
  },
}

// ---- fixed Traefik config file reader ---------------------------------------

const MAX_CONFIG_FILE_BYTES = INVENTORY_MAX_CONFIG_BYTES

/**
 * Read at most INVENTORY_MAX_CONFIG_BYTES from one fixed path (read-only).
 * O_NOFOLLOW rejects symlinks and O_NONBLOCK keeps a FIFO/device from blocking
 * the collector; fstat then requires a regular file.
 */
export function readInventoryConfigFile(path: string): InventoryFileResult {
  let fd: number
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    )
  } catch (error) {
    const code = errnoCode(error)
    if (code === "EACCES" || code === "EPERM") return { status: "permission_denied", content: "" }
    return { status: "unavailable", content: "" }
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) return { status: "unavailable", content: "" }
    const wanted = Math.min(MAX_CONFIG_FILE_BYTES + 1, Math.max(0, stat.size))
    const buffer = Buffer.allocUnsafe(wanted)
    let offset = 0
    while (offset < wanted) {
      const read = readSync(fd, buffer, offset, wanted - offset, offset)
      if (read <= 0) break
      offset += read
    }
    const bytes = buffer.subarray(0, offset)
    if (bytes.length > MAX_CONFIG_FILE_BYTES) {
      return { status: "truncated", content: bytes.subarray(0, MAX_CONFIG_FILE_BYTES).toString("utf8") }
    }
    return { status: "ok", content: bytes.toString("utf8") }
  } catch (error) {
    const code = errnoCode(error)
    if (code === "EACCES" || code === "EPERM") return { status: "permission_denied", content: "" }
    return { status: "unavailable", content: "" }
  } finally {
    try {
      closeSync(fd)
    } catch {
      // best-effort close
    }
  }
}

// ---- hostname extraction ----------------------------------------------------

const HOSTNAME_RE = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*$/

function normalizeHostname(raw: string): string | null {
  let value = raw.trim().toLowerCase()
  if (value.endsWith(".")) value = value.slice(0, -1)
  if (value.length === 0 || !HOSTNAME_RE.test(value)) return null
  return value
}

/** Extract literal `Host(...)`/`HostSNI(...)` hostnames from a Traefik rule. */
export function extractHostnamesFromTraefikRule(rule: string): string[] {
  const found: string[] = []
  const call = /\bHost(?:SNI)?\s*\(\s*([^)]*)\)/g
  let match: RegExpExecArray | null
  while ((match = call.exec(rule)) !== null) {
    const inside = match[1] ?? ""
    const quoted = /[`"']([^`"']+)[`"']/g
    let quotedMatch: RegExpExecArray | null
    let sawQuoted = false
    while ((quotedMatch = quoted.exec(inside)) !== null) {
      sawQuoted = true
      const host = normalizeHostname(quotedMatch[1] ?? "")
      if (host !== null) found.push(host)
    }
    if (!sawQuoted) {
      for (const part of inside.split(",")) {
        const host = normalizeHostname(part)
        if (host !== null) found.push(host)
      }
    }
  }
  return found
}

/** Extract Host() hostnames from a config text without returning the config. */
export function extractHostnamesFromConfig(text: string): string[] {
  const found: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue
    for (const host of extractHostnamesFromTraefikRule(line)) found.push(host)
  }
  return found
}

/** Extract Host() hostnames from only the Traefik router rule labels. */
export function extractHostnamesFromDockerLabels(labels: string): string[] {
  const found: string[] = []
  const entries = labels.split(/,(?=[A-Za-z0-9_.-]+=)/)
  for (const entry of entries) {
    const eq = entry.indexOf("=")
    if (eq <= 0) continue
    const key = entry.slice(0, eq).trim()
    if (!/^traefik\.(?:http|tcp)\.routers\.[A-Za-z0-9_.-]+\.rule$/.test(key)) continue
    for (const host of extractHostnamesFromTraefikRule(entry.slice(eq + 1))) found.push(host)
  }
  return found
}

// ---- parsers ----------------------------------------------------------------

interface ParsedList<T> {
  items: T[]
  truncated: boolean
}

function parseJsonLines(stdout: string): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (isRecord(parsed)) records.push(parsed)
    } catch {
      // A capped partial line is skipped; never surface raw output.
    }
  }
  return records
}

function parseDockerPs(stdout: string): {
  containers: ParsedList<ContainerSummary>
  hostnames: string[]
} {
  const containers: ContainerSummary[] = []
  const hostnames: string[] = []
  let truncated = false
  for (const record of parseJsonLines(stdout)) {
    const labels = stringField(record, ["Labels", "labels"], 16 * 1024)
    for (const host of extractHostnamesFromDockerLabels(labels)) hostnames.push(host)
    const id = stringField(record, ["ID", "Id", "id"], 64)
    const nameRaw = stringField(record, ["Names", "Names", "Name", "name"], 200)
    const name = cleanAllowed(nameRaw.replace(/^\/+/, ""), /^[A-Za-z0-9_.\-/, ]+$/, 120) || "container"
    const image = stringField(record, ["Image", "image"], 200)
    const state = stringField(record, ["State", "state"], 40)
    const status = stringField(record, ["Status", "status"], 160)
    if (id.length === 0 && nameRaw.length === 0) continue
    if (containers.length >= INVENTORY_MAX_CONTAINERS) {
      truncated = true
      continue
    }
    containers.push({
      id: cleanAllowed(id, /^[A-Za-z0-9_.:-]+$/, 64),
      name,
      image,
      state,
      status,
    })
  }
  return { containers: { items: containers, truncated }, hostnames }
}

function parseDockerComposeLs(stdout: string): ParsedList<StackSummary> {
  const stacks: StackSummary[] = []
  let truncated = false
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return { items: [], truncated: false }
  }
  if (!Array.isArray(parsed)) return { items: [], truncated: false }
  for (const entry of parsed) {
    if (!isRecord(entry)) continue
    const name = stringField(entry, ["Name", "name"], 120)
    const status = stringField(entry, ["Status", "status"], 120)
    if (name.length === 0) continue
    if (stacks.length >= INVENTORY_MAX_STACKS) {
      truncated = true
      break
    }
    stacks.push({ name, status })
  }
  return { items: stacks, truncated }
}

function parseDockerImages(stdout: string): ParsedList<ImageSummary> {
  const images: ImageSummary[] = []
  let truncated = false
  for (const record of parseJsonLines(stdout)) {
    const repository = stringField(record, ["Repository", "repository"], 160)
    const tag = stringField(record, ["Tag", "tag"], 80)
    const id = stringField(record, ["ID", "Id", "id"], 64)
    const size = stringField(record, ["Size", "size"], 60)
    const created = stringField(record, ["CreatedSince", "createdSince", "CreatedAt", "createdAt"], 120)
    if (repository.length === 0 && id.length === 0) continue
    if (images.length >= INVENTORY_MAX_IMAGES) {
      truncated = true
      break
    }
    images.push({
      repository,
      tag,
      id: cleanAllowed(id, /^[A-Za-z0-9_.:-]+$/, 64),
      size,
      ...(created.length > 0 ? { created } : {}),
    })
  }
  return { items: images, truncated }
}

function parsePorts(stdout: string): ParsedList<ListeningPort> {
  const ports: ListeningPort[] = []
  const seen = new Set<string>()
  let truncated = false
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    const match = /^(tcp|udp|sctp)\s+\S+\s+\d+\s+\d+\s+(\S+)\s+\S+/.exec(trimmed)
    if (match === null) continue
    const protocol = match[1] ?? ""
    const local = match[2] ?? ""
    const colon = local.lastIndexOf(":")
    if (colon <= 0) continue
    const address = cleanAllowed(local.slice(0, colon), /^[0-9A-Fa-f:.%*\[\]]+$/, 80)
    const port = Number(local.slice(colon + 1))
    if (address.length === 0 || !Number.isInteger(port) || port < 1 || port > 65535) continue
    const key = `${protocol}:${address}:${port}`
    if (seen.has(key)) continue
    seen.add(key)
    if (ports.length >= INVENTORY_MAX_PORTS) {
      truncated = true
      break
    }
    ports.push({ protocol, address, port })
  }
  return { items: ports, truncated }
}

function portSpecFromTarget(target: string): { port: string; protocol?: string } | null {
  const clean = cleanField(target, 80)
  if (clean.length === 0) return null
  const withProto = /^(.+)\/(tcp|udp|sctp)$/i.exec(clean)
  if (withProto !== null) {
    const port = cleanAllowed(withProto[1], /^[A-Za-z0-9_,.-]+$/, 64)
    const protocol = (withProto[2] ?? "").toLowerCase()
    if (port.length === 0) return null
    return { port, protocol }
  }
  const port = cleanAllowed(clean, /^[A-Za-z0-9_,.-]+$/, 64)
  return port.length === 0 ? null : { port }
}

function parseUfw(stdout: string): ParsedList<FirewallOpening> {
  const rules: FirewallOpening[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue
    const match = /^(.+?)\s+(ALLOW|LIMIT)(?:\s+(IN|OUT|FWD))?(?:\s+(.*))?$/i.exec(trimmed)
    if (match === null) continue
    const target = portSpecFromTarget((match[1] ?? "").replace(/\(v6\)/gi, "").trim())
    if (target === null) continue
    const direction = match[3]?.toLowerCase()
    const sourceRaw = (match[4] ?? "").replace(/\(v6\)/gi, "").trim()
    const sourceToken = sourceRaw.split(/\s+/)[0] ?? ""
    const source =
      sourceToken.toLowerCase() === "anywhere"
        ? "Anywhere"
        : cleanAllowed(sourceToken, /^[0-9A-Fa-f:.]+(?:\/\d{1,3})?$/, 80)
    rules.push({
      tool: "ufw",
      action: "allow",
      ...(target.protocol !== undefined ? { protocol: target.protocol } : {}),
      port: target.port,
      ...(source.length > 0 ? { source } : {}),
      ...(direction !== undefined ? { direction } : {}),
    })
  }
  return { items: rules, truncated: false }
}

function parseNft(stdout: string): ParsedList<FirewallOpening> {
  const rules: FirewallOpening[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith("#") || !/\baccept\b/.test(trimmed)) continue
    const protocolMatch = /\b(tcp|udp|sctp|dccp)\b/.exec(trimmed)
    const setPort = /\bdport\s*\{\s*([0-9,\s-]+)\}/.exec(trimmed)
    const singlePort = /\bdport\s+([0-9-]+)/.exec(trimmed)
    const portRaw = setPort?.[1] ?? singlePort?.[1] ?? ""
    const port = cleanAllowed(portRaw.replace(/\s+/g, ""), /^[0-9,-]+$/, 64)
    const saddr = /\b(?:ip|ip6)\s+saddr\s+([0-9A-Fa-f:./]+)/.exec(trimmed)
    const source = cleanAllowed(saddr?.[1] ?? "", /^[0-9A-Fa-f:./]+$/, 80)
    rules.push({
      tool: "nft",
      action: "allow",
      ...(protocolMatch?.[1] !== undefined ? { protocol: protocolMatch[1] } : {}),
      ...(port.length > 0 ? { port } : {}),
      ...(source.length > 0 ? { source } : {}),
    })
  }
  return { items: rules, truncated: false }
}

function parseIptables(stdout: string): ParsedList<FirewallOpening> {
  const rules: FirewallOpening[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith("-A ") || !/\s-j\s+ACCEPT\b/.test(trimmed)) continue
    const chain = cleanAllowed(trimmed.split(/\s+/)[1] ?? "", /^[A-Za-z0-9_.-]+$/, 40)
    const protocolMatch = /\s-p\s+(tcp|udp|sctp|icmp|icmpv6)\b/.exec(trimmed)
    const portMatch = /\s--dport\s+([0-9-]+)\b/.exec(trimmed)
    const sourceMatch = /\s-s\s+([0-9A-Fa-f:./]+)\b/.exec(trimmed)
    const port = cleanAllowed(portMatch?.[1] ?? "", /^[0-9-]+$/, 64)
    const source = cleanAllowed(sourceMatch?.[1] ?? "", /^[0-9A-Fa-f:./]+$/, 80)
    rules.push({
      tool: "iptables",
      action: "allow",
      ...(protocolMatch?.[1] !== undefined ? { protocol: protocolMatch[1] } : {}),
      ...(port.length > 0 ? { port } : {}),
      ...(source.length > 0 ? { source } : {}),
      ...(chain.length > 0 ? { chain } : {}),
    })
  }
  return { items: rules, truncated: false }
}

function combineStatus(statuses: InventoryStatus[], truncated: boolean): InventoryStatus {
  if (truncated || statuses.includes("truncated")) return "truncated"
  if (statuses.includes("ok")) return "ok"
  if (statuses.includes("permission_denied")) return "permission_denied"
  if (statuses.includes("timeout")) return "timeout"
  return "unavailable"
}

// ---- network helpers --------------------------------------------------------

function sanitizeAddress(raw: string, maxChars = 80): string | null {
  const clean = cleanAllowed(raw, /^[0-9A-Fa-f:.%\-]+$/, maxChars)
  return clean.length > 0 ? clean : null
}

function isPublicIpv4(address: string): boolean {
  const parts = address.split(".")
  if (parts.length !== 4) return false
  const nums = parts.map((part) => Number(part))
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b] = nums as [number, number, number, number]
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false
  if (a === 100 && b >= 64 && b <= 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 168) return false
  if (a === 192 && b === 0 && nums[2] === 2) return false
  if (a === 198 && b === 51 && nums[2] === 100) return false
  if (a === 203 && b === 0 && nums[2] === 113) return false
  return true
}

function isPublicIpv6(address: string): boolean {
  const lower = address.toLowerCase().split("%")[0] ?? ""
  if (lower === "::" || lower === "::1") return false
  if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) return false
  if (lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("ff")) return false
  const first = lower.split(":")[0] ?? ""
  return first.length >= 1 && (first.startsWith("2") || first.startsWith("3"))
}

function addressScope(address: string, family: "IPv4" | "IPv6", internal: boolean): string {
  if (internal) return "loopback"
  if (family === "IPv4") {
    if (address.startsWith("169.254.")) return "link_local"
    return isPublicIpv4(address) ? "public" : "private"
  }
  const lower = address.toLowerCase()
  if (lower === "::1") return "loopback"
  if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) {
    return "link_local"
  }
  if (lower.startsWith("fc") || lower.startsWith("fd")) return "private"
  return isPublicIpv6(address) ? "public" : "private"
}

function collectNetworkInterfaces(
  enumerate: () => NodeJS.Dict<NetworkInterfaceInfo[]>,
): {
  status: InventoryStatus
  interfaces: NetworkInterfaceSummary[]
  publicAddresses: string[]
  truncated: boolean
} {
  let raw: NodeJS.Dict<NetworkInterfaceInfo[]>
  try {
    raw = enumerate()
  } catch {
    return { status: "unavailable", interfaces: [], publicAddresses: [], truncated: false }
  }
  const interfaces: NetworkInterfaceSummary[] = []
  const publicAddresses: string[] = []
  let truncated = false
  for (const [rawName, infos] of Object.entries(raw)) {
    if (infos === undefined) continue
    if (interfaces.length >= INVENTORY_MAX_INTERFACES) {
      truncated = true
      break
    }
    const name = cleanField(rawName, 60) || "interface"
    const addresses: NetworkInterfaceSummary["addresses"] = []
    for (const info of infos) {
      if (addresses.length >= INVENTORY_MAX_INTERFACE_ADDRESSES) {
        truncated = true
        break
      }
      const address = sanitizeAddress(info.address)
      if (address === null) continue
      const family: "IPv4" | "IPv6" = info.family === "IPv6" ? "IPv6" : "IPv4"
      const scope = addressScope(address, family, info.internal === true)
      addresses.push({ address, family, scope })
      if (scope === "public" && !publicAddresses.includes(address)) {
        if (publicAddresses.length >= INVENTORY_MAX_PUBLIC_ADDRESSES) truncated = true
        else publicAddresses.push(address)
      }
    }
    interfaces.push({ name, addresses })
  }
  return { status: truncated ? "truncated" : "ok", interfaces, publicAddresses, truncated }
}

async function defaultResolveHost(hostname: string): Promise<string[]> {
  const resolved = await lookup(hostname, { all: true, verbatim: true })
  return resolved.map((entry) => entry.address)
}

async function resolveHostWithTimeout(
  resolver: InventoryDnsResolver,
  hostname: string,
  timeoutMs: number,
): Promise<DnsResolution> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const outcome = await Promise.race([
      resolver(hostname).then((addresses) => ({ kind: "ok" as const, addresses })),
      new Promise<{ kind: "timeout" }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs)
        timer.unref?.()
      }),
    ])
    if (outcome.kind === "timeout") return { hostname, status: "timeout", addresses: [] }
    const addresses: string[] = []
    for (const raw of outcome.addresses) {
      const clean = sanitizeAddress(raw, 64)
      if (clean === null || addresses.includes(clean)) continue
      if (addresses.length >= INVENTORY_MAX_DNS_ADDRESSES) break
      addresses.push(clean)
    }
    return { hostname, status: "ok", addresses }
  } catch {
    return { hostname, status: "unavailable", addresses: [] }
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

// ---- response cap -----------------------------------------------------------

function inventoryBytes(inventory: HostInventory): number {
  return Buffer.byteLength(JSON.stringify(inventory), "utf8")
}

function enforceResponseCap(inventory: HostInventory): HostInventory {
  if (inventoryBytes(inventory) <= INVENTORY_RESPONSE_MAX_BYTES) return inventory
  inventory.truncated = true
  const squeeze = (): boolean => {
    const steps: Array<() => boolean> = [
      () => {
        if (inventory.containers.images.length === 0) return false
        inventory.containers.images.length = Math.floor(inventory.containers.images.length / 2)
        inventory.containers.status = "truncated"
        return true
      },
      () => {
        if (inventory.containers.containers.length === 0) return false
        inventory.containers.containers.length = Math.floor(inventory.containers.containers.length / 2)
        inventory.containers.status = "truncated"
        return true
      },
      () => {
        if (inventory.containers.stacks.length === 0) return false
        inventory.containers.stacks.length = Math.floor(inventory.containers.stacks.length / 2)
        inventory.containers.status = "truncated"
        return true
      },
      () => {
        if (inventory.firewall.items.length === 0) return false
        inventory.firewall.items.length = Math.floor(inventory.firewall.items.length / 2)
        inventory.firewall.status = "truncated"
        return true
      },
      () => {
        if (inventory.ports.items.length === 0) return false
        inventory.ports.items.length = Math.floor(inventory.ports.items.length / 2)
        inventory.ports.status = "truncated"
        return true
      },
      () => {
        if (inventory.network.dns.length === 0) return false
        inventory.network.dns.length = Math.floor(inventory.network.dns.length / 2)
        inventory.network.status = "truncated"
        return true
      },
      () => {
        if (inventory.hostnames.items.length === 0) return false
        inventory.hostnames.items.length = Math.floor(inventory.hostnames.items.length / 2)
        inventory.hostnames.status = "truncated"
        return true
      },
      () => {
        if (inventory.network.interfaces.length === 0) return false
        inventory.network.interfaces.length = Math.floor(inventory.network.interfaces.length / 2)
        inventory.network.status = "truncated"
        return true
      },
    ]
    let changed = false
    for (const step of steps) {
      if (inventoryBytes(inventory) <= INVENTORY_RESPONSE_MAX_BYTES) break
      if (step()) changed = true
    }
    return changed
  }
  let guard = 0
  while (inventoryBytes(inventory) > INVENTORY_RESPONSE_MAX_BYTES && guard < 64) {
    guard += 1
    if (!squeeze()) break
  }
  if (inventoryBytes(inventory) > INVENTORY_RESPONSE_MAX_BYTES) {
    inventory.hostnames = { status: "truncated", items: [] }
    inventory.network = { status: "truncated", interfaces: [], publicAddresses: [], dns: [] }
    inventory.ports = { status: "truncated", items: [] }
    inventory.firewall = { status: "truncated", items: [] }
    inventory.containers = { status: "truncated", containers: [], stacks: [], images: [] }
    inventory.truncated = true
  }
  return inventory
}

// ---- collector --------------------------------------------------------------

interface CollectedList<T> {
  items: T[]
  truncated: boolean
}

function addHostnames(target: string[], seen: Set<string>, hosts: readonly string[]): boolean {
  let truncated = false
  for (const host of hosts) {
    if (seen.has(host)) continue
    if (target.length >= INVENTORY_MAX_HOSTNAMES) {
      truncated = true
      break
    }
    seen.add(host)
    target.push(host)
  }
  return truncated
}

/**
 * Collect one bounded, sanitized host inventory snapshot. Never throws;
 * individual sections report their own typed status.
 */
export async function collectHostInventory(options: CollectInventoryOptions = {}): Promise<HostInventory> {
  const runner = options.runner ?? realInventoryRunner
  const readConfigFile = options.readConfigFile ?? readInventoryConfigFile
  const enumerateInterfaces = options.networkInterfaces ?? osNetworkInterfaces
  const resolveHost = options.resolveHost ?? defaultResolveHost
  const timeoutMs = Math.max(100, Math.floor(options.commandTimeoutMs ?? INVENTORY_COMMAND_TIMEOUT_MS))
  const dnsTimeoutMs = Math.max(10, Math.floor(options.dnsTimeoutMs ?? INVENTORY_DNS_TIMEOUT_MS))

  const runFixed = async (argv: readonly string[]): Promise<InventoryCommandResult> => {
    try {
      return await runner.run({ argv, timeoutMs, maxBytes: INVENTORY_COMMAND_MAX_BYTES })
    } catch {
      return { status: "unavailable", stdout: "" }
    }
  }

  const [ssResult, dockerPsResult, composeResult, imageResult, ufwResult, nftResult, iptablesResult] = await Promise.all([
    runFixed(["ss", "-H", "-lntu"]),
    runFixed(["docker", "ps", "-a", "--no-trunc", "--format", "{{json .}}"]),
    runFixed(["docker", "compose", "ls", "--all", "--format", "json"]),
    runFixed(["docker", "image", "ls", "--no-trunc", "--format", "{{json .}}"]),
    runFixed(["ufw", "status"]),
    runFixed(["nft", "list", "ruleset"]),
    runFixed(["iptables", "-S"]),
  ])

  // Hostnames from the fixed Traefik config paths + docker router labels only.
  const hostnames: string[] = []
  const seenHostnames = new Set<string>()
  const hostnameStatuses: InventoryStatus[] = []
  let hostnamesTruncated = false
  for (const configPath of TRAEFIK_CONFIG_PATHS) {
    let read: InventoryFileResult
    try {
      read = readConfigFile(configPath)
    } catch (error) {
      const code = errnoCode(error)
      read = { status: code === "EACCES" || code === "EPERM" ? "permission_denied" : "unavailable", content: "" }
    }
    hostnameStatuses.push(read.status)
    if (read.status === "ok" || read.status === "truncated") {
      if (read.status === "truncated") hostnamesTruncated = true
      if (addHostnames(hostnames, seenHostnames, extractHostnamesFromConfig(read.content))) hostnamesTruncated = true
    }
  }
  const dockerPs = parseDockerPs(dockerPsResult.stdout)
  hostnameStatuses.push(dockerPsResult.status)
  if (dockerPsResult.status === "truncated") hostnamesTruncated = true
  if (addHostnames(hostnames, seenHostnames, dockerPs.hostnames)) hostnamesTruncated = true
  hostnames.sort()
  const hostnameSectionStatus = combineStatus(hostnameStatuses, hostnamesTruncated)

  // Ports.
  const ports = parsePorts(ssResult.stdout)
  const portsTruncated = ports.truncated || ssResult.status === "truncated"
  const portItems = ports.items.slice(0, INVENTORY_MAX_PORTS)
  const portsStatus = combineStatus([ssResult.status], portsTruncated)

  // Firewall openings (open/allow rules only, normalized; no raw lines).
  const firewallRules: FirewallOpening[] = []
  let firewallTruncated = false
  for (const [status, parsed] of [
    [ufwResult.status, parseUfw(ufwResult.stdout)],
    [nftResult.status, parseNft(nftResult.stdout)],
    [iptablesResult.status, parseIptables(iptablesResult.stdout)],
  ] as const) {
    if ((status === "ok" || status === "truncated") && parsed.items.length > 0) {
      const room = INVENTORY_MAX_FIREWALL_RULES - firewallRules.length
      if (parsed.items.length > room) firewallTruncated = true
      firewallRules.push(...parsed.items.slice(0, Math.max(0, room)))
    }
    if (status === "truncated") firewallTruncated = true
  }
  const firewallStatus = combineStatus(
    [ufwResult.status, nftResult.status, iptablesResult.status],
    firewallTruncated,
  )

  // Containers / stacks / images.
  const containers = dockerPs.containers
  const stacks = parseDockerComposeLs(composeResult.stdout)
  const images = parseDockerImages(imageResult.stdout)
  const containersTruncated =
    containers.truncated ||
    stacks.truncated ||
    images.truncated ||
    dockerPsResult.status === "truncated" ||
    composeResult.status === "truncated" ||
    imageResult.status === "truncated"
  const containersStatus = combineStatus(
    [dockerPsResult.status, composeResult.status, imageResult.status],
    containersTruncated,
  )
  const containerSection: HostInventory["containers"] = {
    status: containersStatus,
    containers: containers.items.slice(0, INVENTORY_MAX_CONTAINERS),
    stacks: stacks.items.slice(0, INVENTORY_MAX_STACKS),
    images: images.items.slice(0, INVENTORY_MAX_IMAGES),
  }

  // Interfaces + DNS resolution of served hostnames.
  const network = collectNetworkInterfaces(enumerateInterfaces)
  const hostnamesForDns = hostnames.slice(0, INVENTORY_MAX_DNS_LOOKUPS)
  const dnsTruncated = hostnames.length > INVENTORY_MAX_DNS_LOOKUPS
  const dns = await Promise.all(hostnamesForDns.map((hostname) => resolveHostWithTimeout(resolveHost, hostname, dnsTimeoutMs)))
  let networkTruncated = network.truncated || dnsTruncated
  for (const entry of dns) {
    if (entry.status === "ok" && entry.addresses.length >= INVENTORY_MAX_DNS_ADDRESSES) networkTruncated = true
  }
  let networkStatus: InventoryStatus
  if (network.status === "unavailable") networkStatus = "unavailable"
  else if (networkTruncated) networkStatus = "truncated"
  else if (dns.length > 0 && dns.every((entry) => entry.status === "timeout")) networkStatus = "timeout"
  else networkStatus = "ok"

  const anyTruncated =
    hostnameSectionStatus === "truncated" ||
    networkStatus === "truncated" ||
    portsStatus === "truncated" ||
    firewallStatus === "truncated" ||
    containersStatus === "truncated"

  const inventory: HostInventory = {
    version: 1,
    generatedAt: (options.now ?? Date.now)(),
    truncated: anyTruncated,
    hostnames: { status: hostnameSectionStatus, items: hostnames },
    network: {
      status: networkStatus,
      interfaces: network.interfaces,
      publicAddresses: network.publicAddresses,
      dns,
    },
    ports: { status: portsStatus, items: portItems },
    firewall: { status: firewallStatus, items: firewallRules },
    containers: containerSection,
  }
  return enforceResponseCap(inventory)
}
