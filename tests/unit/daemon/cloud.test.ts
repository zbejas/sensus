/**
 * Embedded cloud client (docs/cloud.md): the daemon REST status/reload, the
 * unpaired = no egress invariant, and the tunnel's terminal 401 handling.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { NoopEventSink, MemoryStore } from "../../../src/engine/index.ts"
import { createDaemonApp, type DaemonInfo } from "../../../src/daemon/index.ts"
import {
  BLOCKED_OPS,
  CLOUD_CHAT_IMAGE_MAX_BYTES,
  CLOUD_CHAT_IMAGE_MAX_COUNT,
  CLOUD_CHAT_TASK_AGENT_MAX_CHARS,
  CLOUD_CHAT_TASK_DESCRIPTION_MAX_CHARS,
  CLOUD_CHAT_TASK_MAX_COUNT,
  CLOUD_CHAT_TASK_TITLE_MAX_CHARS,
  FILE_GREP_DEFAULT_LIMIT,
  FILE_GREP_MAX_DEPTH,
  FILE_GREP_MAX_LINE_CHARS,
  FILE_GREP_MAX_TOTAL_BYTES,
  FILE_GREP_MAX_WALK_ENTRIES,
  FILE_GREP_REGEX_MAX_LINE_CHARS,
  FILE_LIST_MAX_ENTRIES,
  FILE_READ_MAX_BYTES,
  FILE_READ_MAX_LIMIT,
  FILE_READ_MAX_SCAN_BYTES,
  RelayBroker,
  runWrapUpDelayMs,
} from "../../../src/daemon/cloud/broker.ts"
import type { ConnectorToCloud } from "../../../src/daemon/cloud/protocol.ts"
import type { DaemonFrame, LocalDaemonLike } from "../../../src/daemon/cloud/daemonClient.ts"
import { CloudTunnel, type TunnelBrokerLike } from "../../../src/daemon/cloud/tunnel.ts"
import { generateIdentity } from "../../../src/auth/identity.ts"
import { defaultPolicy, type AuthPolicy } from "../../../src/auth/policy.ts"
import type { DaemonUpdateOutcome } from "../../../src/update.ts"

const TOKEN = "0123456789abcdef0123456789abcdef"
const auth = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` })

function makeInfo(): DaemonInfo {
  return {
    ok: true,
    name: "sensus-daemon",
    version: "9.9.9",
    pid: 4242,
    platform: "linux",
    startedAt: 1_000_000,
    uptimeMs: 1234,
    socket: "/run/user/1000/sensus-1000/daemon.sock",
    home: "/home/tester/.config/sensus",
    uid: 1000,
    unixUser: "tester",
    tcp: { host: "127.0.0.1", port: 54321 },
    shells: 0,
    persistent: false,
    instance: { instanceId: "test-instance", createdAt: 1, version: "9.9.9" },
  }
}

function makeApp(over: Partial<Parameters<typeof createDaemonApp>[0]> = {}) {
  return createDaemonApp({
    token: TOKEN,
    version: "9.9.9",
    info: makeInfo,
    memory: () => new MemoryStore({ dir: "/nonexistent-cloud-test", limits: { memory: 1, host: 1, journal: 1 } }),
    events: new NoopEventSink(),
    ...over,
  })
}

const unpaired = {
  paired: false,
  enabled: false,
  cloud: null,
  instanceId: null,
  fingerprint: null,
  unixUser: null,
  runsAsRoot: false,
  connected: false,
  state: "unpaired" as const,
  lastError: null,
  profile: null,
}

describe("daemon cloud routes", () => {
  test("status is bearer-gated and secret-free", async () => {
    const app = makeApp({
      cloud: {
        status: () => ({
          paired: true,
          enabled: true,
          cloud: "https://cloud.example",
          instanceId: "inst_1",
          fingerprint: "abcd-efgh-ijkl-mnop",
          unixUser: "tester",
          runsAsRoot: false,
          connected: true,
          state: "ready",
          lastError: null,
          profile: null,
        }),
        reload: async () => unpaired,
      },
    })
    const unauthorized = await app.handle(new Request("http://localhost/v1/cloud/status"))
    expect(unauthorized.status).toBe(401)
    const res = await app.handle(new Request("http://localhost/v1/cloud/status", { headers: auth(TOKEN) }))
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body["cloud"]).toBe("https://cloud.example")
    expect(body["unixUser"]).toBe("tester")
    expect(JSON.stringify(body)).not.toContain("deviceToken")
    expect(JSON.stringify(body)).not.toContain("privateKey")
  })

  test("reload calls the client and returns the new status", async () => {
    let reloads = 0
    const app = makeApp({
      cloud: {
        status: () => unpaired,
        reload: async () => {
          reloads++
          return { ...unpaired, state: "unpaired" }
        },
      },
    })
    const res = await app.handle(new Request("http://localhost/v1/cloud/reload", { method: "POST", headers: auth(TOKEN) }))
    expect(res.status).toBe(200)
    expect(reloads).toBe(1)
  })
})

function fakeBroker(): TunnelBrokerLike {
  return {
    rpc: async () => ({ ok: true, result: {} }),
    openStream: async () => ({ ok: false, code: "unused", message: "unused" }),
    streamSend: () => ({ ok: true }),
    closeStream: async () => false,
    closeAll: async () => {},
    daemonFacts: async () => ({ state: "running" }),
  }
}

/** A WebSocket that fails its upgrade before firing `open`. */
class FailedUpgradeSocket {
  bufferedAmount = 0
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>()

  constructor() {
    queueMicrotask(() => {
      for (const listener of this.listeners.get("error") ?? []) listener({})
      for (const listener of this.listeners.get("close") ?? []) listener({ code: 1006, reason: "" })
    })
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  }

  close(): void {}
  send(): void {}
}

describe("cloud tunnel upgrade diagnostics", () => {
  test("a failed upgrade reports the HTTP status from the probe", async () => {
    const logs: string[] = []
    const tunnel = new CloudTunnel({
      cloudUrl: "https://cloud.example",
      instanceId: "inst_1",
      deviceToken: "token",
      identity: generateIdentity(),
      policy: defaultPolicy(),
      broker: fakeBroker(),
      connectorVersion: "9.9.9",
      host: { hostname: "box", platform: "linux", arch: "x64" },
      WebSocketImpl: FailedUpgradeSocket as unknown as typeof WebSocket,
      fetchImpl: async () =>
        new Response("<html>Forbidden</html>", {
          status: 403,
          headers: { "content-type": "text/html" },
        }),
      probeUpgrade: true,
      reconnectBaseMs: 60_000,
      reconnectMaxMs: 60_000,
      onLog: (level, message) => {
        if (level === "warn") logs.push(message)
      },
    })
    tunnel.start()
    await Bun.sleep(20)
    expect(tunnel.state).toBe("reconnecting")
    expect(logs.join("\n")).toContain("cloud tunnel upgrade failed: HTTP 403 text/html")
    await tunnel.stop()
  })
})

describe("cloud tunnel preflight", () => {
  test("a revoked/unauthorized whoami stops instead of reconnecting forever", async () => {
    const stopped: string[] = []
    const tunnel = new CloudTunnel({
      cloudUrl: "https://cloud.example",
      instanceId: "inst_1",
      deviceToken: "token",
      identity: generateIdentity(),
      policy: defaultPolicy(),
      broker: fakeBroker(),
      connectorVersion: "9.9.9",
      host: { hostname: "box", platform: "linux", arch: "x64" },
      preflight: true,
      fetchImpl: async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }),
      WebSocketImpl: class {
        constructor() {
          throw new Error("must not open a socket after a 401")
        }
      } as unknown as typeof WebSocket,
      reconnectBaseMs: 1,
      reconnectMaxMs: 1,
      onStopped: (reason) => stopped.push(reason),
    })
    tunnel.start()
    await Bun.sleep(20)
    expect(tunnel.state).toBe("stopped")
    expect(stopped).toEqual(["unauthorized"])
  })
})

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64")

/** A local daemon stand-in that records requests and replays chat events. */
class FakeLocalDaemon implements LocalDaemonLike {
  readonly clientId = "local_1"
  readonly connected = true
  readonly sent: string[] = []
  readonly requests: Array<{ op: string; params: Record<string, unknown> | undefined; timeoutMs: number | undefined }> = []
  private frameHandler: ((raw: string, frame: DaemonFrame) => void) | null = null

  async connect(): Promise<{ clientId: string; protocol: string; version: string }> {
    return { clientId: this.clientId, protocol: "v1", version: "9.9.9" }
  }

  async request(op: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>> {
    this.requests.push({ op, params, timeoutMs })
    if (op === "terminal.open") return { shellId: "shell_1" }
    if (op === "chat.attach" || op === "chat.open") return { chatId: "chat_1", state: { messages: [] } }
    if (op === "chat.send") return { accepted: true, mode: "sent" }
    return {}
  }

  sendRaw(raw: string): void {
    this.sent.push(raw)
  }

  onFrame(handler: (raw: string, frame: DaemonFrame) => void): () => void {
    this.frameHandler = handler
    return () => {
      this.frameHandler = null
    }
  }

  onEvent(): () => void {
    return () => {}
  }

  onClose(): () => void {
    return () => {}
  }

  close(): void {}

  emit(frame: DaemonFrame): void {
    this.frameHandler?.(JSON.stringify(frame), frame)
  }
}

async function chatImageHarness(): Promise<{ broker: RelayBroker; client: FakeLocalDaemon; emitted: ConnectorToCloud[] }> {
  const client = new FakeLocalDaemon()
  const emitted: ConnectorToCloud[] = []
  const broker = new RelayBroker({
    policy: { ...defaultPolicy(), scopes: ["view", "chat"] },
    discover: async () => ({ ok: false, code: "daemon_socket_missing", message: "not running", state: "stopped" }),
    dataDir: "/nonexistent-cloud-images",
    clientFactory: () => client,
  })
  const opened = await broker.openStream("stream-1", "chat", { chatId: "chat_1" }, (frame) => emitted.push(frame))
  expect(opened.ok).toBe(true)
  return { broker, client, emitted }
}

function runHarness(): { broker: RelayBroker; client: FakeLocalDaemon } {
  const client = new FakeLocalDaemon()
  const broker = new RelayBroker({
    policy: { ...defaultPolicy(), scopes: ["view", "orchestrator"] },
    discover: async () => ({ ok: false, code: "daemon_socket_missing", message: "not running", state: "stopped" }),
    dataDir: "/nonexistent-cloud-runs",
    clientFactory: () => client,
  })
  return { broker, client }
}

function sendImages(broker: RelayBroker, images: unknown, text = "look"): ReturnType<RelayBroker["streamSend"]> {
  return broker.streamSend(
    "stream-1",
    JSON.stringify({ type: "req", id: "r1", op: "chat.send", chatId: "chat_1", text, images }),
  )
}

function forwarded(broker: RelayBroker, client: FakeLocalDaemon): Record<string, unknown> {
  const sent = client.sent.at(-1)
  expect(sent).toBeDefined()
  return JSON.parse(sent!) as Record<string, unknown>
}

describe("cloud chat images", () => {
  test("validates and forwards png/jpeg images to the local daemon", async () => {
    const { broker, client } = await chatImageHarness()
    const images = [
      { name: "a.png", mediaType: "image/png", data: base64(PNG) },
      { name: "b.jpg", mediaType: "image/jpeg", data: base64(JPEG) },
    ]
    expect(sendImages(broker, images)).toEqual({ ok: true })
    const frame = forwarded(broker, client)
    expect(frame).toMatchObject({ type: "req", id: "r1", op: "chat.send", chatId: "chat_1", text: "look" })
    expect(frame["images"]).toEqual(images)
  })

  test("omits an empty images array and still accepts a text-only send", async () => {
    const { broker, client } = await chatImageHarness()
    expect(sendImages(broker, [])).toEqual({ ok: true })
    expect(Object.hasOwn(forwarded(broker, client), "images")).toBe(false)
  })

  test("rejects malformed, oversized, and mismatched images without forwarding", async () => {
    const { broker, client } = await chatImageHarness()
    const png = base64(PNG)
    const tooMany = Array.from({ length: CLOUD_CHAT_IMAGE_MAX_COUNT + 1 }, (_, i) => ({
      name: `${i}.png`,
      mediaType: "image/png",
      data: png,
    }))
    const oversized = Buffer.alloc(CLOUD_CHAT_IMAGE_MAX_BYTES + 1)
    oversized.set(PNG)
    const cases: unknown[] = [
      "not-an-array",
      tooMany,
      [{ name: "", mediaType: "image/png", data: png }],
      [{ name: "a.png", mediaType: "image/svg+xml", data: png }],
      [{ name: "a.png", mediaType: "image/png", data: "not base64" }],
      [{ name: "a.png", mediaType: "image/png", data: "AAAA" }],
      [{ name: "a.png", mediaType: "image/png", data: base64(JPEG) }],
      [{ name: "big.png", mediaType: "image/png", data: Buffer.from(oversized).toString("base64") }],
    ]
    for (const images of cases) {
      expect(sendImages(broker, images)).toMatchObject({ ok: false, code: "invalid_request" })
    }
    expect(client.sent).toHaveLength(0)
  })

  test("strips host paths from chat.message and chat.state image records", async () => {
    const { client, emitted } = await chatImageHarness()
    const images = [
      {
        id: "abc123",
        name: "shot.png",
        mediaType: "image/png",
        bytes: 8,
        path: "/home/tester/.config/sensus/assets/abc123.png",
        width: 640,
        height: 480,
        private: "drop-me",
      },
    ]
    client.emit({
      type: "evt",
      event: "chat.message",
      chatId: "chat_1",
      message: { id: 1, role: "user", content: "hi", ts: 1, images },
    })
    client.emit({
      type: "evt",
      event: "chat.state",
      chatId: "chat_1",
      state: { messages: [{ id: 1, role: "user", content: "hi", ts: 1, images }], status: "idle" },
    })
    // A non-image path (tool args) must survive: only image records are bounded.
    client.emit({
      type: "evt",
      event: "chat.message",
      chatId: "chat_1",
      message: { id: 2, role: "tool", content: "", ts: 2, tool: { name: "read_file", args: { path: "/tmp/notes.md" } } },
    })
    const frames = emitted.filter((frame) => frame.t === "stream.frame") as Array<Extract<ConnectorToCloud, { t: "stream.frame" }>>
    const payloads = frames.map((frame) => JSON.parse(frame.data) as Record<string, unknown>)
    const message = payloads[0]?.["message"] as Record<string, unknown>
    expect(message["images"]).toEqual([{ id: "abc123", name: "shot.png", mediaType: "image/png", bytes: 8, width: 640, height: 480 }])
    const state = payloads[1]?.["state"] as { messages: Array<Record<string, unknown>> }
    expect(state.messages[0]?.["images"]).toEqual([{ id: "abc123", name: "shot.png", mediaType: "image/png", bytes: 8, width: 640, height: 480 }])
    const tool = payloads[2]?.["message"] as { tool: { args: { path: string } } }
    expect(tool.tool.args.path).toBe("/tmp/notes.md")
    expect(JSON.stringify(payloads)).not.toContain("/home/tester")
  })
})

describe("cloud chat background tasks", () => {
  test("bounds and sanitizes backgroundTasks on chat.meta and chat.state.meta", async () => {
    const { client, emitted } = await chatImageHarness()
    const validTasks = Array.from({ length: CLOUD_CHAT_TASK_MAX_COUNT + 5 }, (_, index) => ({
      id: index + 1,
      kind: index % 2 === 0 ? "shell" : "subagent",
      title: `echo /home/tester/secret/${index} ${"x".repeat(300)}`,
      status: index === 0 ? "running" : "done",
      startedAt: 1_000 + index,
      ...(index === 0 ? {} : { finishedAt: 2_000 + index }),
      exitCode: index === 0 ? null : 0,
      owner: "owner-secret",
      agent: `agent /home/tester/${"a".repeat(120)}`,
      description: `/home/tester/.config/sensus/${"d".repeat(300)}`,
      path: "/home/tester/.config/sensus/extra",
      unknown: "drop-me",
    }))
    const malformed = [
      { id: 0, kind: "shell", title: "bad id", status: "running", startedAt: 1 },
      { id: 99, kind: "shell", title: "bad status", status: "bogus", startedAt: 1 },
      { id: 100, kind: "process", title: "bad kind", status: "running", startedAt: 1 },
      { id: 101, kind: "shell", title: "bad startedAt", status: "running", startedAt: Number.NaN },
    ]
    const meta = {
      selectedModel: "main@model",
      activeJobCount: 3,
      backgroundTasks: [...malformed, ...validTasks],
      sessionTitle: "keep me",
    }
    client.emit({ type: "evt", event: "chat.meta", chatId: "chat_1", meta })
    client.emit({
      type: "evt",
      event: "chat.state",
      chatId: "chat_1",
      state: {
        messages: [],
        status: "idle",
        meta: {
          ...meta,
          backgroundTasks: [
            {
              id: 7,
              kind: "subagent",
              title: "read /etc/passwd",
              status: "killed",
              startedAt: 5,
              finishedAt: 6,
              exitCode: null,
              owner: "owner-secret",
              extra: "drop-me",
            },
          ],
        },
      },
    })
    client.emit({
      type: "evt",
      event: "chat.meta",
      chatId: "chat_1",
      meta: { activeJobCount: 1, backgroundTasks: "not-an-array", sessionTitle: "still here" },
    })

    const frames = emitted.filter((frame) => frame.t === "stream.frame") as Array<Extract<ConnectorToCloud, { t: "stream.frame" }>>
    const payloads = frames.map((frame) => JSON.parse(frame.data) as Record<string, unknown>)
    const chatMeta = payloads[0]?.["meta"] as Record<string, unknown>
    expect(chatMeta["selectedModel"]).toBe("main@model")
    expect(chatMeta["sessionTitle"]).toBe("keep me")
    expect(chatMeta["activeJobCount"]).toBe(3)
    const tasks = chatMeta["backgroundTasks"] as Array<Record<string, unknown>>
    expect(tasks).toHaveLength(CLOUD_CHAT_TASK_MAX_COUNT)
    expect(tasks.map((task) => task["id"])).toEqual(Array.from({ length: CLOUD_CHAT_TASK_MAX_COUNT }, (_, index) => index + 1))
    const first = tasks[0]!
    expect(first).toMatchObject({ id: 1, kind: "shell", status: "running", startedAt: 1_000, exitCode: null })
    expect(Object.hasOwn(first, "finishedAt")).toBe(false)
    expect((first["title"] as string).length).toBeLessThanOrEqual(CLOUD_CHAT_TASK_TITLE_MAX_CHARS)
    expect((first["agent"] as string).length).toBeLessThanOrEqual(CLOUD_CHAT_TASK_AGENT_MAX_CHARS)
    expect((first["description"] as string).length).toBeLessThanOrEqual(CLOUD_CHAT_TASK_DESCRIPTION_MAX_CHARS)
    for (const key of ["owner", "path", "unknown"]) expect(Object.hasOwn(first, key)).toBe(false)

    const state = payloads[1]?.["state"] as { meta: Record<string, unknown> }
    expect(state.meta["activeJobCount"]).toBe(3)
    const stateTasks = state.meta["backgroundTasks"] as Array<Record<string, unknown>>
    expect(stateTasks).toHaveLength(1)
    expect(stateTasks[0]).toMatchObject({ id: 7, kind: "subagent", status: "killed", startedAt: 5, finishedAt: 6, exitCode: null })
    expect(stateTasks[0]?.["title"]).toBe("read [redacted]")
    expect(Object.hasOwn(stateTasks[0]!, "owner")).toBe(false)
    expect(Object.hasOwn(stateTasks[0]!, "extra")).toBe(false)

    const invalidMeta = payloads[2]?.["meta"] as Record<string, unknown>
    expect(invalidMeta["backgroundTasks"]).toEqual([])
    expect(invalidMeta["activeJobCount"]).toBe(1)
    expect(invalidMeta["sessionTitle"]).toBe("still here")

    const serialized = JSON.stringify(payloads)
    expect(serialized).not.toContain("/home/tester")
    expect(serialized).not.toContain("/etc/passwd")
    expect(serialized).not.toContain("owner-secret")
    expect(serialized).not.toContain("drop-me")
  })

  test("forwards chat.background and chat.taskKill with normalized frames and audit logs", async () => {
    const logs: string[] = []
    const client = new FakeLocalDaemon()
    const broker = new RelayBroker({
      policy: { ...defaultPolicy(), scopes: ["view", "chat"] },
      discover: async () => ({ ok: false, code: "daemon_socket_missing", message: "not running", state: "stopped" }),
      dataDir: "/nonexistent-cloud-tasks",
      clientFactory: () => client,
      onLog: (_level, message) => logs.push(message),
    })
    const opened = await broker.openStream("stream-1", "chat", { chatId: "chat_1" }, () => {})
    expect(opened.ok).toBe(true)
    expect(BLOCKED_OPS.has("chat.background")).toBe(false)
    expect(BLOCKED_OPS.has("chat.taskKill")).toBe(false)

    expect(
      broker.streamSend(
        "stream-1",
        JSON.stringify({ type: "req", id: "r1", op: "chat.background", chatId: "chat_1", text: "secret command" }),
      ),
    ).toEqual({ ok: true })
    expect(forwarded(broker, client)).toEqual({ type: "req", id: "r1", op: "chat.background", chatId: "chat_1" })

    expect(
      broker.streamSend(
        "stream-1",
        JSON.stringify({
          type: "req",
          id: "r2",
          op: "chat.taskKill",
          chatId: "chat_1",
          taskId: 7,
          command: "secret command",
        }),
      ),
    ).toEqual({ ok: true })
    expect(forwarded(broker, client)).toEqual({ type: "req", id: "r2", op: "chat.taskKill", chatId: "chat_1", taskId: 7 })
    expect(logs.some((line) => line.includes("chat.background"))).toBe(true)
    expect(logs.some((line) => line.includes("chat.taskKill"))).toBe(true)
    expect(logs.join("\n")).not.toContain("secret command")
  })

  test("refuses mismatched chat ids, unknown ops, invalid task ids, and missing scopes", async () => {
    const { broker, client } = await chatImageHarness()
    const send = (op: string, extra: Record<string, unknown> = {}): ReturnType<RelayBroker["streamSend"]> =>
      broker.streamSend("stream-1", JSON.stringify({ type: "req", id: "r1", op, chatId: "chat_1", ...extra }))

    expect(send("chat.background", { chatId: "chat_2" })).toMatchObject({ ok: false, code: "invalid_request" })
    expect(send("chat.nope")).toMatchObject({ ok: false, code: "blocked_op" })
    for (const taskId of [0, -1, 1.5, "7", null, undefined]) {
      const frame: Record<string, unknown> = { type: "req", id: "r1", op: "chat.taskKill", chatId: "chat_1" }
      if (taskId !== undefined) frame["taskId"] = taskId
      expect(broker.streamSend("stream-1", JSON.stringify(frame))).toMatchObject({ ok: false, code: "invalid_request" })
    }
    expect(client.sent).toHaveLength(0)

    const noChat = new FakeLocalDaemon()
    const denied = new RelayBroker({
      policy: { ...defaultPolicy(), scopes: ["view"] },
      discover: async () => ({ ok: false, code: "daemon_socket_missing", message: "not running", state: "stopped" }),
      dataDir: "/nonexistent-cloud-tasks",
      clientFactory: () => noChat,
    })
    const opened = await denied.openStream("stream-1", "chat", { chatId: "chat_1" }, () => {})
    expect(opened.ok).toBe(true)
    expect(
      denied.streamSend("stream-1", JSON.stringify({ type: "req", id: "r1", op: "chat.background", chatId: "chat_1" })),
    ).toMatchObject({ ok: false, code: "scope_required", message: "chat" })
    expect(
      denied.streamSend("stream-1", JSON.stringify({ type: "req", id: "r2", op: "chat.taskKill", chatId: "chat_1", taskId: 1 })),
    ).toMatchObject({ ok: false, code: "scope_required", message: "chat" })
    expect(noChat.sent).toHaveLength(0)
  })
})

describe("cloud run approval", () => {
  test("applies full-auto and confirm with the host slash command before the prompt", async () => {
    const fullAuto = runHarness()
    const opened = await fullAuto.broker.openStream(
      "run-1",
      "run",
      { prompt: "do the work", approval: "full-auto" },
      () => {},
    )
    expect(opened.ok).toBe(true)
    const fullAutoSends = fullAuto.client.requests.filter((entry) => entry.op === "chat.send")
    expect(fullAutoSends.map((entry) => entry.params?.["text"])).toEqual(["/yolo", "do the work"])
    expect(fullAutoSends.map((entry) => entry.params?.["chatId"])).toEqual(["chat_1", "chat_1"])
    await fullAuto.broker.closeStream("run-1", "test_done")

    const confirm = runHarness()
    const openedConfirm = await confirm.broker.openStream(
      "run-2",
      "run",
      { prompt: "review only", approval: "confirm" },
      () => {},
    )
    expect(openedConfirm.ok).toBe(true)
    const confirmSends = confirm.client.requests.filter((entry) => entry.op === "chat.send")
    expect(confirmSends.map((entry) => entry.params?.["text"])).toEqual(["/yolo off", "review only"])
    await confirm.broker.closeStream("run-2", "test_done")
  })

  test("leaves the host default alone when approval is absent", async () => {
    const { broker, client } = runHarness()
    const opened = await broker.openStream("run-3", "run", { prompt: "no override" }, () => {})
    expect(opened.ok).toBe(true)
    const sends = client.requests.filter((entry) => entry.op === "chat.send")
    expect(sends.map((entry) => entry.params?.["text"])).toEqual(["no override"])
    await broker.closeStream("run-3", "test_done")
  })

  test("rejects an unknown approval value before opening a shell or chat", async () => {
    const { broker, client } = runHarness()
    const opened = await broker.openStream("run-4", "run", { prompt: "x", approval: "inherit" }, () => {})
    expect(opened).toMatchObject({ ok: false, code: "invalid_request" })
    expect(client.requests).toHaveLength(0)
  })
})

describe("cloud run wrap-up signal", () => {
  interface FakeScheduledTimer {
    handle: ReturnType<typeof setTimeout>
    fn: () => void
    ms: number
    cleared: boolean
  }

  function fakeTimers(): {
    scheduled: FakeScheduledTimer[]
    setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
    clearTimer: (handle: ReturnType<typeof setTimeout>) => void
    find: (ms: number) => FakeScheduledTimer
  } {
    const scheduled: FakeScheduledTimer[] = []
    const setTimer = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
      const handle = {} as ReturnType<typeof setTimeout>
      scheduled.push({ handle, fn, ms, cleared: false })
      return handle
    }
    const clearTimer = (handle: ReturnType<typeof setTimeout>): void => {
      const found = scheduled.find((timer) => timer.handle === handle)
      if (found !== undefined) found.cleared = true
    }
    const find = (ms: number): FakeScheduledTimer => {
      const found = scheduled.find((timer) => timer.ms === ms)
      expect(found).toBeDefined()
      return found!
    }
    return { scheduled, setTimer, clearTimer, find }
  }

  function wrapBroker(timers: ReturnType<typeof fakeTimers>, client: FakeLocalDaemon, emitted: ConnectorToCloud[]): RelayBroker {
    return new RelayBroker({
      policy: { ...defaultPolicy(), scopes: ["view", "orchestrator"] },
      discover: async () => ({ ok: false, code: "daemon_socket_missing", message: "not running", state: "stopped" }),
      dataDir: "/nonexistent-cloud-wrap",
      clientFactory: () => client,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    })
  }

  test("fires at floor(0.8 * timeoutSec * 1000) on the run's own chat while the full timeout still closes", async () => {
    expect(runWrapUpDelayMs(100)).toBe(80_000)
    const timers = fakeTimers()
    const client = new FakeLocalDaemon()
    const emitted: ConnectorToCloud[] = []
    const broker = wrapBroker(timers, client, emitted)
    const opened = await broker.openStream("run-wrap", "run", { prompt: "do work", timeoutSec: 100 }, (frame) => emitted.push(frame))
    expect(opened.ok).toBe(true)

    const wrap = timers.find(80_000)
    const timeout = timers.find(100_000)
    expect(timers.scheduled).toHaveLength(2)
    expect(wrap.cleared).toBe(false)
    expect(timeout.cleared).toBe(false)

    wrap.fn()
    await Bun.sleep(0)
    const wrapRequests = client.requests.filter((entry) => entry.op === "chat.wrapUp")
    expect(wrapRequests).toHaveLength(1)
    expect(wrapRequests[0]?.params).toEqual({ chatId: "chat_1" })
    expect(wrapRequests[0]?.params && Object.hasOwn(wrapRequests[0].params, "text")).toBe(false)

    timeout.fn()
    for (let i = 0; i < 20; i++) {
      if (emitted.some((frame) => frame.t === "stream.closed")) break
      await Bun.sleep(5)
    }
    const closed = emitted.find((frame) => frame.t === "stream.closed")
    expect(closed).toMatchObject({ t: "stream.closed", streamId: "run-wrap", code: 1000, reason: "timeout" })
    // The timeout kill still ran (abort + shell kill) and no wrap-up was sent again.
    expect(client.requests.some((entry) => entry.op === "chat.abort")).toBe(true)
    expect(client.requests.some((entry) => entry.op === "terminal.kill")).toBe(true)
    expect(client.requests.filter((entry) => entry.op === "chat.wrapUp")).toHaveLength(1)
  })

  test("is cleared on chat.done and stream close, and late callbacks emit no frames", async () => {
    const timers = fakeTimers()
    const client = new FakeLocalDaemon()
    const emitted: ConnectorToCloud[] = []
    const broker = wrapBroker(timers, client, emitted)
    const opened = await broker.openStream("run-clear", "run", { prompt: "finish early", timeoutSec: 100 }, (frame) => emitted.push(frame))
    expect(opened.ok).toBe(true)
    const wrap = timers.find(80_000)
    const timeout = timers.find(100_000)

    client.emit({ type: "evt", event: "chat.status", chatId: "chat_1", status: "streaming" })
    client.emit({ type: "evt", event: "chat.done", chatId: "chat_1" })
    expect(wrap.cleared).toBe(true)
    // Even if a stale callback somehow ran after done, no wrap-up/request or frame.
    wrap.fn()
    await Bun.sleep(0)
    expect(client.requests.filter((entry) => entry.op === "chat.wrapUp")).toHaveLength(0)

    // Closing the stream clears both remaining timers and emits no late frames.
    const framesBeforeClose = emitted.length
    await broker.closeStream("run-clear", "closed")
    expect(timeout.cleared).toBe(true)
    timeout.fn()
    wrap.fn()
    await Bun.sleep(0)
    expect(emitted.length).toBe(framesBeforeClose)
    expect(client.requests.filter((entry) => entry.op === "chat.wrapUp")).toHaveLength(0)

    // Detaching a fresh run before 80% clears both timers; stale callbacks are no-ops.
    const timers2 = fakeTimers()
    const client2 = new FakeLocalDaemon()
    const emitted2: ConnectorToCloud[] = []
    const broker2 = wrapBroker(timers2, client2, emitted2)
    const opened2 = await broker2.openStream("run-detach", "run", { prompt: "later", timeoutSec: 100 }, (frame) =>
      emitted2.push(frame),
    )
    expect(opened2.ok).toBe(true)
    const wrap2 = timers2.find(80_000)
    const timeout2 = timers2.find(100_000)
    await broker2.closeStream("run-detach", "closed")
    expect(wrap2.cleared).toBe(true)
    expect(timeout2.cleared).toBe(true)
    const beforeLate = emitted2.length
    wrap2.fn()
    timeout2.fn()
    await Bun.sleep(0)
    expect(emitted2.length).toBe(beforeLate)
    expect(client2.requests.filter((entry) => entry.op === "chat.wrapUp")).toHaveLength(0)
  })
})

type SocketListener = (event: unknown) => void

/** A WebSocket stand-in that records outbound frames and replays inbound ones. */
class RecordingSocket {
  static instances: RecordingSocket[] = []
  bufferedAmount = 0
  private readonly sent: string[] = []
  private readonly listeners = new Map<string, SocketListener[]>()

  constructor() {
    RecordingSocket.instances.push(this)
  }

  addEventListener(type: string, listener: SocketListener): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  send(text: string): void {
    this.sent.push(text)
  }

  close(): void {
    // no-op: the tunnel owns teardown
  }

  emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }

  frames(): Array<Record<string, unknown>> {
    return this.sent.map((text) => JSON.parse(text) as Record<string, unknown>)
  }
}

/** A socket that reports the cloud's duplicate-connection close immediately. */
class ReplacedSocket extends RecordingSocket {
  constructor() {
    super()
    queueMicrotask(() => {
      this.emit("open", {})
      this.emit("close", { code: 4409, reason: "replaced_by_new_connection" })
    })
  }
}

function updateBroker(opts: {
  policy?: Partial<AuthPolicy>
  updateDaemon?: (input: { check: boolean; version: string | null }) => Promise<DaemonUpdateOutcome>
}): RelayBroker {
  return new RelayBroker({
    policy: { ...defaultPolicy(), scopes: ["view", "control"], ...opts.policy },
    discover: async () => ({ ok: false, code: "daemon_socket_missing", message: "not running", state: "stopped" }),
    dataDir: "/nonexistent-cloud-update",
    ...(opts.updateDaemon !== undefined ? { updateDaemon: opts.updateDaemon } : {}),
  })
}

const checkedUpdate: DaemonUpdateOutcome = {
  ok: true,
  result: {
    ok: true,
    action: "check",
    currentVersion: "0.1.0",
    latestVersion: "0.2.0",
    updateAvailable: true,
    updated: false,
    restarting: false,
  },
}

describe("daemon.update", () => {
  test("requires control and the host-local updateDaemon opt-in", async () => {
    const noControl = updateBroker({
      policy: { scopes: ["view"], updateDaemon: true },
      updateDaemon: async () => checkedUpdate,
    })
    expect(await noControl.rpc("daemon.update", { check: true })).toMatchObject({
      ok: false,
      code: "scope_required",
    })

    const disabled = updateBroker({
      policy: { updateDaemon: false },
      updateDaemon: async () => checkedUpdate,
    })
    const refusal = await disabled.rpc("daemon.update", { check: true })
    expect(refusal).toMatchObject({ ok: false, code: "update_disabled" })
    expect(refusal.message).toContain("sensus cloud scopes --update on")

    const unavailable = updateBroker({ policy: { updateDaemon: true } })
    expect(await unavailable.rpc("daemon.update", { check: true })).toEqual({
      ok: false,
      code: "update_unavailable",
      message: "this daemon cannot update itself",
    })
  })

  test("maps check/install results and validates params", async () => {
    const calls: Array<{ check: boolean; version: string | null }> = []
    const installed: DaemonUpdateOutcome = {
      ok: true,
      result: {
        ok: true,
        action: "install",
        currentVersion: "0.1.0",
        latestVersion: "0.2.0",
        updateAvailable: true,
        updated: true,
        restarting: true,
        message: "installed v0.2.0; the daemon is restarting",
      },
    }
    const broker = updateBroker({
      policy: { updateDaemon: true },
      updateDaemon: async (input) => {
        calls.push(input)
        return input.check ? checkedUpdate : installed
      },
    })

    expect(await broker.rpc("daemon.update", { check: true })).toEqual(checkedUpdate)
    expect(await broker.rpc("daemon.update", { version: "v0.2.0" })).toEqual(installed)
    expect(await broker.rpc("daemon.update", {})).toEqual(installed)
    expect(await broker.rpc("daemon.update", { version: "LATEST" })).toEqual(installed)
    expect(calls).toEqual([
      { check: true, version: null },
      { check: false, version: "v0.2.0" },
      { check: false, version: null },
      { check: false, version: null },
    ])

    const invalid: unknown[] = [
      { check: "yes" },
      { version: 42 },
      { version: "" },
      { version: "-bad" },
      { version: "../escape" },
      { version: "x".repeat(41) },
    ]
    for (const params of invalid) {
      expect(await broker.rpc("daemon.update", params)).toMatchObject({ ok: false, code: "invalid_request" })
    }
    expect(calls).toHaveLength(4)
  })

  test("forwards a typed update failure without a synthetic success", async () => {
    const broker = updateBroker({
      policy: { updateDaemon: true },
      updateDaemon: async () => ({ ok: false, code: "update_failed", message: "installer exited with code 3" }),
    })
    expect(await broker.rpc("daemon.update", {})).toEqual({
      ok: false,
      code: "update_failed",
      message: "installer exited with code 3",
    })
  })
})

describe("cloud tunnel daemon.update advertisement", () => {
  async function helloFeatures(policy: AuthPolicy): Promise<string[]> {
    const before = RecordingSocket.instances.length
    const tunnel = new CloudTunnel({
      cloudUrl: "https://cloud.example",
      instanceId: "inst_1",
      deviceToken: "token",
      identity: generateIdentity(),
      policy,
      broker: fakeBroker(),
      connectorVersion: "9.9.9",
      host: { hostname: "box", platform: "linux", arch: "x64" },
      WebSocketImpl: RecordingSocket as unknown as typeof WebSocket,
      reconnectBaseMs: 60_000,
      reconnectMaxMs: 60_000,
    })
    tunnel.start()
    const socket = RecordingSocket.instances[before]
    expect(socket).toBeDefined()
    socket!.emit("open", {})
    socket!.emit("message", { data: JSON.stringify({ t: "challenge", nonce: "nonce", exp: Date.now() + 10_000 }) })
    socket!.emit("message", { data: JSON.stringify({ t: "auth.ok" }) })
    await Bun.sleep(20)
    const hello = socket!.frames().find((frame) => frame["t"] === "hello")
    await tunnel.stop()
    return (hello?.["features"] as string[] | undefined) ?? []
  }

  test("advertises only when updateDaemon is on and control is granted", async () => {
    const enabled = await helloFeatures({ ...defaultPolicy(), scopes: ["view", "control"], updateDaemon: true })
    expect(enabled).toContain("daemon.update")

    const noControl = await helloFeatures({ ...defaultPolicy(), scopes: ["view"], updateDaemon: true })
    expect(noControl).not.toContain("daemon.update")

    const disabled = await helloFeatures({ ...defaultPolicy(), scopes: ["view", "control"], updateDaemon: false })
    expect(disabled).not.toContain("daemon.update")
  })

  test("advertises chat.tasks unconditionally", async () => {
    const features = await helloFeatures({ ...defaultPolicy(), scopes: ["view"] })
    expect(features).toContain("chat.tasks")
  })

  test("advertises files.read only when readFiles is on and allowedCwd is non-empty", async () => {
    const enabled = await helloFeatures({ ...defaultPolicy(), scopes: ["view"], readFiles: true, allowedCwd: ["/tmp"] })
    expect(enabled).toContain("files.read")

    const noRoots = await helloFeatures({ ...defaultPolicy(), scopes: ["view"], readFiles: true, allowedCwd: [] })
    expect(noRoots).not.toContain("files.read")

    const disabled = await helloFeatures({ ...defaultPolicy(), scopes: ["view"], readFiles: false, allowedCwd: ["/tmp"] })
    expect(disabled).not.toContain("files.read")

    const noView = await helloFeatures({ ...defaultPolicy(), scopes: [], readFiles: true, allowedCwd: ["/tmp"] })
    expect(noView).not.toContain("files.read")
  })

  test("advertises host.inventory only when inventory is on and view is granted", async () => {
    const enabled = await helloFeatures({ ...defaultPolicy(), scopes: ["view"], inventory: true })
    expect(enabled).toContain("host.inventory")

    const disabled = await helloFeatures({ ...defaultPolicy(), scopes: ["view"], inventory: false })
    expect(disabled).not.toContain("host.inventory")

    const noView = await helloFeatures({ ...defaultPolicy(), scopes: [], inventory: true })
    expect(noView).not.toContain("host.inventory")
  })
})

const fileTempDirs: string[] = []

function fileTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "sensus-cloud-files-"))
  fileTempDirs.push(dir)
  return realpathSync(dir)
}

afterEach(() => {
  for (const dir of fileTempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fileBroker(policy: Partial<AuthPolicy> = {}): RelayBroker {
  return new RelayBroker({
    policy: { ...defaultPolicy(), scopes: ["view"], readFiles: true, ...policy },
    discover: async () => ({ ok: false, code: "daemon_socket_missing", message: "not running", state: "stopped" }),
    dataDir: "/nonexistent-cloud-files",
  })
}

function fileFixture(): { root: string; outside: string } {
  const root = fileTempRoot()
  const outside = fileTempRoot()
  writeFileSync(join(root, "alpha.txt"), "alpha\nbeta\ngamma\n")
  mkdirSync(join(root, "sub"), { recursive: true })
  writeFileSync(join(root, "sub", "nested.txt"), "nested line\nAlpha here\n")
  mkdirSync(join(root, ".git"), { recursive: true })
  writeFileSync(join(root, ".git", "config"), "ALPHA_GIT\n")
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true })
  writeFileSync(join(root, "node_modules", "pkg", "readme.md"), "ALPHA_NODE_MODULES\n")
  writeFileSync(join(root, "binary.bin"), Buffer.concat([Buffer.from("ALPHA"), Buffer.from([0]), Buffer.from("more")]))
  writeFileSync(join(root, "large.txt"), "ALPHA" + "x".repeat(1024 * 1024))
  const secret = join(outside, "secret.txt")
  writeFileSync(secret, "TOP SECRET\n")
  symlinkSync(secret, join(root, "escape.txt"))
  symlinkSync(join(root, "alpha.txt"), join(root, "inside-link.txt"))
  mkdirSync(join(outside, "dir"), { recursive: true })
  writeFileSync(join(outside, "dir", "hidden.txt"), "ALPHA_HIDDEN\n")
  symlinkSync(join(outside, "dir"), join(root, "escape-dir"))
  return { root, outside }
}

describe("cloud read-only file ops", () => {
  test("refuse without readFiles or view, and when allowedCwd is empty", async () => {
    const root = fileTempRoot()
    writeFileSync(join(root, "a.txt"), "hello\n")
    const disabled = fileBroker({ readFiles: false, allowedCwd: [root] })
    const calls: Array<[string, Record<string, unknown>]> = [
      ["file.list", { path: root }],
      ["file.read", { path: join(root, "a.txt") }],
      ["file.grep", { path: root, pattern: "hello" }],
    ]
    for (const [op, params] of calls) {
      const res = await disabled.rpc(op, params)
      expect(res).toMatchObject({ ok: false, code: "files_read_disabled" })
      expect(res.message).toContain("sensus cloud scopes --read-files on")
      expect(res.message).toContain("--allow-cwd")
    }

    const noView = fileBroker({ scopes: [], readFiles: true, allowedCwd: [root] })
    expect(await noView.rpc("file.list", {})).toMatchObject({ ok: false, code: "scope_required" })

    const noRoots = fileBroker({ allowedCwd: [] })
    for (const [op, params] of calls) {
      const res = await noRoots.rpc(op, params)
      expect(res).toMatchObject({ ok: false, code: "path_not_allowed" })
      expect(res.message).toContain("--allow-cwd")
    }
  })

  test("reads a bounded line window and clamps offsets/limits/content", async () => {
    const { root } = fileFixture()
    const broker = fileBroker({ allowedCwd: [root] })
    const path = join(root, "alpha.txt")

    const full = await broker.rpc("file.read", { path })
    expect(full.ok).toBe(true)
    expect(full.result).toMatchObject({
      path,
      offset: 1,
      limit: 500,
      content: "alpha\nbeta\ngamma\n",
      truncated: false,
      more: false,
    })

    const window = await broker.rpc("file.read", { path, offset: 2, limit: 2 })
    expect(window.result).toMatchObject({ path, offset: 2, limit: 2, content: "beta\ngamma", more: true, truncated: false })

    const clamped = await broker.rpc("file.read", { path, offset: 0, limit: 9999 })
    expect(clamped.result).toMatchObject({ offset: 1, limit: FILE_READ_MAX_LIMIT })

    const beyond = await broker.rpc("file.read", { path, offset: 10, limit: 2 })
    expect(beyond.result).toMatchObject({ content: "", more: false })

    const missing = await broker.rpc("file.read", { path: join(root, "missing.txt") })
    expect(missing).toMatchObject({ ok: false, code: "not_found" })

    const dir = await broker.rpc("file.read", { path: root })
    expect(dir).toMatchObject({ ok: false, code: "invalid_request" })

    const hugeLines = Array.from({ length: 600 }, (_, i) => `${i}:` + "z".repeat(600)).join("\n")
    const hugePath = join(root, "huge-lines.txt")
    writeFileSync(hugePath, hugeLines)
    const clipped = await broker.rpc("file.read", { path: hugePath, limit: 2000 })
    expect(clipped.result?.["truncated"]).toBe(true)
    expect(clipped.result?.["more"]).toBe(true)
    expect(Buffer.byteLength(clipped.result?.["content"] as string, "utf8")).toBeLessThanOrEqual(FILE_READ_MAX_BYTES)
    expect((clipped.result?.["content"] as string).endsWith("\uFFFD")).toBe(false)
  })

  test("refuses path traversal, symlink escapes, NULs, invalid params, and relative paths with multiple roots", async () => {
    const { root, outside } = fileFixture()
    const other = fileTempRoot()
    writeFileSync(join(other, "other.txt"), "other\n")
    const broker = fileBroker({ allowedCwd: [root] })

    const symlinkRead = await broker.rpc("file.read", { path: join(root, "escape.txt") })
    expect(symlinkRead).toMatchObject({ ok: false, code: "path_not_allowed" })
    const escapeDir = await broker.rpc("file.list", { path: join(root, "escape-dir") })
    expect(escapeDir).toMatchObject({ ok: false, code: "path_not_allowed" })
    const traversal = await broker.rpc("file.read", { path: join(root, "..", basename(outside), "secret.txt") })
    expect(traversal).toMatchObject({ ok: false, code: "path_not_allowed" })
    const nul = await broker.rpc("file.read", { path: join(root, "alpha.txt") + "\0" })
    expect(nul).toMatchObject({ ok: false, code: "invalid_request" })

    const relativeSingle = await broker.rpc("file.read", { path: "alpha.txt" })
    expect(relativeSingle.ok).toBe(true)
    expect(relativeSingle.result?.["path"]).toBe("alpha.txt")
    expect(relativeSingle.result?.["content"]).toBe("alpha\nbeta\ngamma\n")
    const nestedRelative = await broker.rpc("file.read", { path: "sub/nested.txt" })
    expect(nestedRelative.ok).toBe(true)

    const twoRoots = fileBroker({ allowedCwd: [root, other] })
    expect(await twoRoots.rpc("file.read", { path: "alpha.txt" })).toMatchObject({ ok: false, code: "path_not_allowed" })
    expect((await twoRoots.rpc("file.read", { path: join(other, "other.txt") })).ok).toBe(true)

    const invalidParams: Array<[string, unknown]> = [
      ["file.read", {}],
      ["file.read", { path: 42 }],
      ["file.read", { path: join(root, "alpha.txt"), offset: Number.NaN }],
      ["file.read", { path: join(root, "alpha.txt"), offset: Number.POSITIVE_INFINITY }],
      ["file.read", { path: join(root, "alpha.txt"), limit: "2" }],
      ["file.list", { path: root, depth: Number.NaN }],
      ["file.list", { path: 7 }],
      ["file.list", { path: "" }],
      ["file.grep", { path: root, pattern: "" }],
      ["file.grep", { path: root, pattern: "x".repeat(201) }],
      ["file.grep", { path: root, pattern: "[" }],
      ["file.grep", { path: root, pattern: "x", regex: "false" }],
      ["file.grep", { path: root, pattern: "x", ignoreCase: 1 }],
      ["file.grep", { path: root, pattern: "x", limit: Number.NaN }],
      ["file.grep", { path: root, pattern: "x", maxFiles: Number.POSITIVE_INFINITY }],
    ]
    for (const [op, params] of invalidParams) {
      expect(await broker.rpc(op, params)).toMatchObject({ ok: false, code: "invalid_request" })
    }
    expect(await broker.rpc("file.read", "not-an-object")).toMatchObject({ ok: false, code: "invalid_request" })
  })

  test("lists roots, walks depth without following symlinks, sorts, and enforces caps", async () => {
    const { root, outside } = fileFixture()
    const broker = fileBroker({ allowedCwd: [root] })

    const roots = await broker.rpc("file.list", {})
    expect(roots.ok).toBe(true)
    expect(roots.result).toEqual({
      entries: [{ path: root, name: basename(root), type: "dir" }],
      truncated: false,
    })

    const shallow = await broker.rpc("file.list", { path: root })
    const entries = shallow.result?.["entries"] as Array<Record<string, unknown>>
    expect(shallow.result?.["truncated"]).toBe(false)
    const names = entries.map((entry) => entry["name"])
    expect(names).toEqual([...names].sort((a, b) => ((a as string) < (b as string) ? -1 : (a as string) > (b as string) ? 1 : 0)))
    const symlink = entries.find((entry) => entry["name"] === "escape.txt")
    expect(symlink).toMatchObject({ path: join(root, "escape.txt"), type: "symlink" })
    expect(Object.hasOwn(symlink ?? {}, "size")).toBe(false)
    const file = entries.find((entry) => entry["name"] === "alpha.txt")
    expect(file).toMatchObject({ path: join(root, "alpha.txt"), type: "file", size: 17 })
    expect(entries.some((entry) => entry["name"] === "sub" && entry["type"] === "dir")).toBe(true)

    const deep = await broker.rpc("file.list", { path: root, depth: 3 })
    const deepEntries = deep.result?.["entries"] as Array<Record<string, unknown>>
    expect(deepEntries.some((entry) => entry["path"] === join(root, "sub", "nested.txt") && entry["type"] === "file")).toBe(true)
    expect(JSON.stringify(deepEntries)).not.toContain(outside)
    expect(deepEntries.some((entry) => entry["path"] === join(root, "escape-dir"))).toBe(true)
    expect(deepEntries.some((entry) => entry["type"] === "symlink" && entry["path"] === join(root, "inside-link.txt"))).toBe(true)

    mkdirSync(join(root, "d1", "d2", "d3", "d4"), { recursive: true })
    writeFileSync(join(root, "d1", "d2", "d3", "d4", "deep.txt"), "deep\n")
    const depthBound = await broker.rpc("file.list", { path: root, depth: 99 })
    const boundedEntries = depthBound.result?.["entries"] as Array<Record<string, unknown>>
    expect(boundedEntries.some((entry) => entry["path"] === join(root, "d1", "d2", "d3", "d4"))).toBe(false)
    expect(boundedEntries.some((entry) => entry["path"] === join(root, "d1", "d2", "d3"))).toBe(true)

    const notDir = await broker.rpc("file.list", { path: join(root, "alpha.txt") })
    expect(notDir).toMatchObject({ ok: false, code: "invalid_request" })

    const crowded = fileTempRoot()
    for (let i = 0; i < FILE_LIST_MAX_ENTRIES + 5; i++) {
      writeFileSync(join(crowded, `f-${String(i).padStart(4, "0")}.txt`), "")
    }
    const capped = await fileBroker({ allowedCwd: [crowded] }).rpc("file.list", { path: crowded })
    expect((capped.result?.["entries"] as unknown[]).length).toBe(FILE_LIST_MAX_ENTRIES)
    expect(capped.result?.["truncated"]).toBe(true)
  })

  test("greps literal and regex, honors ignoreCase, skips .git/node_modules/binary/large/symlinks, and caps results", async () => {
    const { root } = fileFixture()
    const broker = fileBroker({ allowedCwd: [root] })

    // The fixture's only plain-text alphas are alpha.txt (1) and sub/nested.txt (Alpha, not case-sensitive).
    const literal = await broker.rpc("file.grep", { path: root, pattern: "alpha", regex: false })
    expect(literal.ok).toBe(true)
    expect(literal.result?.["matches"]).toEqual([{ path: join(root, "alpha.txt"), line: 1, text: "alpha" }])
    expect(literal.result?.["scannedFiles"]).toBe(2)
    expect(literal.result?.["truncated"]).toBe(false)

    const insensitive = await broker.rpc("file.grep", { path: root, pattern: "alpha", regex: false, ignoreCase: true })
    expect(insensitive.result?.["matches"]).toEqual([
      { path: join(root, "alpha.txt"), line: 1, text: "alpha" },
      { path: join(root, "sub", "nested.txt"), line: 2, text: "Alpha here" },
    ])

    const regex = await broker.rpc("file.grep", { path: root, pattern: "nested\\s+line" })
    expect(regex.result?.["matches"]).toEqual([{ path: join(root, "sub", "nested.txt"), line: 1, text: "nested line" }])
    const regexInsensitive = await broker.rpc("file.grep", { path: join(root, "sub", "nested.txt"), pattern: "^alpha" , ignoreCase: true })
    expect(regexInsensitive.result?.["matches"]).toEqual([{ path: join(root, "sub", "nested.txt"), line: 2, text: "Alpha here" }])

    // Skipped buckets never match.
    const skipped = await broker.rpc("file.grep", { path: root, pattern: "ALPHA", regex: false })
    expect(skipped.result?.["matches"]).toEqual([])
    const gitOnly = await broker.rpc("file.grep", { path: root, pattern: "ALPHA_GIT", regex: false })
    expect(gitOnly.result?.["matches"]).toEqual([])
    const modulesOnly = await broker.rpc("file.grep", { path: root, pattern: "ALPHA_NODE_MODULES", regex: false })
    expect(modulesOnly.result?.["matches"]).toEqual([])

    const escaped = await broker.rpc("file.grep", { path: join(root, "escape.txt"), pattern: "TOP" })
    expect(escaped).toMatchObject({ ok: false, code: "path_not_allowed" })

    const longLine = join(root, "long.txt")
    writeFileSync(longLine, "clip " + "x".repeat(500) + "\n")
    const clipped = await broker.rpc("file.grep", { path: longLine, pattern: "clip", regex: false })
    const clippedMatch = (clipped.result?.["matches"] as Array<Record<string, unknown>>)[0]
    expect(clippedMatch?.["text"]).toHaveLength(FILE_GREP_MAX_LINE_CHARS)

    const many = join(root, "many.txt")
    writeFileSync(many, Array.from({ length: 5 }, (_, i) => `hit ${i}`).join("\n"))
    const limited = await broker.rpc("file.grep", { path: many, pattern: "hit" })
    expect((limited.result?.["matches"] as unknown[]).length).toBe(FILE_GREP_DEFAULT_LIMIT < 5 ? FILE_GREP_DEFAULT_LIMIT : 5)
    const capped = await broker.rpc("file.grep", { path: many, pattern: "hit", limit: 2 })
    expect((capped.result?.["matches"] as unknown[]).length).toBe(2)
    expect(capped.result?.["truncated"]).toBe(true)

    const multi = fileTempRoot()
    for (let i = 0; i < 4; i++) writeFileSync(join(multi, `f${i}.txt`), "hit\n")
    const maxFiles = await fileBroker({ allowedCwd: [multi] }).rpc("file.grep", { path: multi, pattern: "hit", maxFiles: 2 })
    expect(maxFiles.result?.["scannedFiles"]).toBe(2)
    expect(maxFiles.result?.["truncated"]).toBe(true)

    const total = fileTempRoot()
    for (let i = 0; i < 12; i++) {
      writeFileSync(join(total, `t${String(i).padStart(2, "0")}.txt`), "hit\n" + "q".repeat(900_000))
    }
    const totalCapped = await fileBroker({ allowedCwd: [total] }).rpc("file.grep", { path: total, pattern: "hit" })
    expect(totalCapped.result?.["truncated"]).toBe(true)
    const totalScanned = totalCapped.result?.["scannedFiles"] as number
    // Nine full files plus a partial tenth reach the 8 MiB scan cap.
    expect(totalScanned).toBe(10)
    expect((totalCapped.result?.["matches"] as unknown[]).length).toBe(totalScanned)
    expect(totalScanned * 900_004).toBeGreaterThan(FILE_GREP_MAX_TOTAL_BYTES)
    expect((totalScanned - 1) * 900_004).toBeLessThan(FILE_GREP_MAX_TOTAL_BYTES)
  })

  test("caps grep traversal entries and depth independently of maxFiles", async () => {
    const wide = fileTempRoot()
    // Directories alone do not count toward maxFiles, so only the traversal cap stops this.
    for (let i = 0; i < FILE_GREP_MAX_WALK_ENTRIES + 5; i++) {
      mkdirSync(join(wide, `d-${String(i).padStart(5, "0")}`))
    }
    const wideResult = await fileBroker({ allowedCwd: [wide] }).rpc("file.grep", {
      path: wide,
      pattern: "hit",
      maxFiles: 500,
    })
    expect(wideResult.ok).toBe(true)
    expect(wideResult.result?.["matches"]).toEqual([])
    expect(wideResult.result?.["truncated"]).toBe(true)

    const deep = fileTempRoot()
    let cursor = deep
    for (let i = 0; i < FILE_GREP_MAX_DEPTH + 4; i++) {
      cursor = join(cursor, `d${i}`)
    }
    mkdirSync(cursor, { recursive: true })
    writeFileSync(join(cursor, "needle.txt"), "needle\n")
    const deepResult = await fileBroker({ allowedCwd: [deep] }).rpc("file.grep", {
      path: deep,
      pattern: "needle",
    })
    expect(deepResult.ok).toBe(true)
    expect(deepResult.result?.["matches"]).toEqual([])
    expect(deepResult.result?.["truncated"]).toBe(true)
  })

  test("rejects catastrophic regex patterns fast and bounds regex line input", async () => {
    const root = fileTempRoot()
    const line = "a".repeat(5000) + "b\n"
    writeFileSync(join(root, "aaaa.txt"), line)
    const broker = fileBroker({ allowedCwd: [root] })

    const started = performance.now()
    const nested = await broker.rpc("file.grep", { path: root, pattern: "(a+)+b" })
    const nestedElapsed = performance.now() - started
    expect(nested).toMatchObject({ ok: false, code: "invalid_request" })
    expect(nested.message).toContain("nested repetition")
    expect(nestedElapsed).toBeLessThan(250)

    const ambiguous = await broker.rpc("file.grep", { path: root, pattern: "(a|aa)+b" })
    expect(ambiguous).toMatchObject({ ok: false, code: "invalid_request" })
    expect(ambiguous.message).toContain("ambiguous alternation")

    // Normal alternation and regex still work.
    writeFileSync(join(root, "normal.txt"), "alpha gamma\n")
    const normal = await broker.rpc("file.grep", { path: join(root, "normal.txt"), pattern: "(alpha|beta)\\s+gamma" })
    expect(normal.ok).toBe(true)
    expect((normal.result?.["matches"] as unknown[]).length).toBe(1)

    const longLine = join(root, "long-regex.txt")
    writeFileSync(longLine, "x".repeat(FILE_GREP_REGEX_MAX_LINE_CHARS + 50) + "TAIL\n")
    const tailRegex = await broker.rpc("file.grep", { path: longLine, pattern: "TAIL" })
    expect(tailRegex.ok).toBe(true)
    expect(tailRegex.result?.["matches"]).toEqual([])
    expect(tailRegex.result?.["truncated"]).toBe(true)
    const prefixRegex = await broker.rpc("file.grep", { path: longLine, pattern: "^x+$" })
    expect((prefixRegex.result?.["matches"] as unknown[]).length).toBe(1)
    const tailLiteral = await broker.rpc("file.grep", { path: longLine, pattern: "TAIL", regex: false })
    expect((tailLiteral.result?.["matches"] as unknown[]).length).toBe(1)
  }, 3000)

  test("refuses non-regular files without opening or blocking", async () => {
    const { root } = fileFixture()
    const broker = fileBroker({ allowedCwd: [root] })
    const directory = await broker.rpc("file.read", { path: root })
    expect(directory).toMatchObject({ ok: false, code: "invalid_request" })
    expect(directory.message).toContain("directory")

    const fifo = join(root, "named-pipe")
    const made = Bun.spawnSync(["mkfifo", fifo])
    expect(made.exitCode).toBe(0)
    const read = await broker.rpc("file.read", { path: fifo })
    expect(read).toMatchObject({ ok: false, code: "invalid_request" })
    expect(read.message).toContain("not a regular file")
    const grep = await broker.rpc("file.grep", { path: fifo, pattern: "x" })
    expect(grep).toMatchObject({ ok: false, code: "invalid_request" })
    expect(grep.message).toContain("regular file or directory")
    const list = await broker.rpc("file.list", { path: fifo })
    expect(list).toMatchObject({ ok: false, code: "invalid_request" })
    expect(list.message).toContain("not a directory")
  }, 3000)

  test("bounds file.read scan work on very large files", async () => {
    const root = fileTempRoot()
    const path = join(root, "large-lines.txt")
    const row = "x".repeat(99) + "\n"
    const count = Math.ceil((FILE_READ_MAX_SCAN_BYTES + 256 * 1024) / row.length)
    writeFileSync(path, row.repeat(count))
    const res = await fileBroker({ allowedCwd: [root] }).rpc("file.read", {
      path,
      offset: count + 10,
      limit: 5,
    })
    expect(res.ok).toBe(true)
    expect(res.result?.["content"]).toBe("")
    expect(res.result?.["more"]).toBe(true)
    expect(res.result?.["note"]).toContain("beyond what sensus scans")
  }, 3000)
})

describe("cloud tunnel duplicate connections", () => {
  test("a 4409 replaced_by_new_connection stops and never reconnects", async () => {
    const before = RecordingSocket.instances.length
    const stopped: string[] = []
    const warnings: string[] = []
    const tunnel = new CloudTunnel({
      cloudUrl: "https://cloud.example",
      instanceId: "inst_1",
      deviceToken: "token",
      identity: generateIdentity(),
      policy: defaultPolicy(),
      broker: fakeBroker(),
      connectorVersion: "9.9.9",
      host: { hostname: "box", platform: "linux", arch: "x64" },
      WebSocketImpl: ReplacedSocket as unknown as typeof WebSocket,
      reconnectBaseMs: 1,
      reconnectMaxMs: 1,
      onStopped: (reason) => stopped.push(reason),
      onLog: (level, message) => {
        if (level === "warn") warnings.push(message)
      },
    })
    tunnel.start()
    await Bun.sleep(30)
    expect(tunnel.state).toBe("stopped")
    expect(stopped).toEqual(["replaced"])
    expect(warnings.join("\n")).toContain("took over this cloud instance")
    // No second socket: the old code reconnected after the close.
    expect(RecordingSocket.instances.length).toBe(before + 1)
  })
})
