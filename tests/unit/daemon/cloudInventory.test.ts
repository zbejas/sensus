import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import type { NetworkInterfaceInfo } from "node:os"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defaultPolicy } from "../../../src/auth/policy.ts"
import { RelayBroker } from "../../../src/daemon/cloud/broker.ts"
import { TUNNEL_OP_NAMES, tunnelOpSpec } from "../../../src/daemon/cloud/ops.ts"
import {
  collectHostInventory,
  extractHostnamesFromConfig,
  extractHostnamesFromDockerLabels,
  INVENTORY_COMMAND_MAX_BYTES,
  INVENTORY_COMMAND_TIMEOUT_MS,
  INVENTORY_MAX_CONFIG_BYTES,
  INVENTORY_MAX_CONTAINERS,
  INVENTORY_MAX_DNS_LOOKUPS,
  INVENTORY_MAX_HOSTNAMES,
  INVENTORY_MAX_IMAGES,
  INVENTORY_MAX_PORTS,
  INVENTORY_MAX_STACKS,
  INVENTORY_MAX_FIREWALL_RULES,
  INVENTORY_SAFE_ENV,
  INVENTORY_RESPONSE_MAX_BYTES,
  TRAEFIK_CONFIG_PATHS,
  readInventoryConfigFile,
  realInventoryRunner,
  type HostInventory,
  type InventoryCommandRequest,
  type InventoryCommandResult,
  type InventoryCommandRunner,
  type InventoryFileResult,
} from "../../../src/daemon/cloud/inventory.ts"

class FakeRunner implements InventoryCommandRunner {
  readonly requests: InventoryCommandRequest[] = []

  constructor(private readonly responses: Record<string, InventoryCommandResult>) {}

  async run(request: InventoryCommandRequest): Promise<InventoryCommandResult> {
    this.requests.push(request)
    return this.responses[request.argv.join(" ")] ?? { status: "unavailable", stdout: "" }
  }
}

const CMD = {
  ss: "ss -H -lntu",
  ps: "docker ps -a --no-trunc --format {{json .}}",
  compose: "docker compose ls --all --format json",
  images: "docker image ls --no-trunc --format {{json .}}",
  ufw: "ufw status",
  nft: "nft list ruleset",
  iptables: "iptables -S",
} as const

function interfacesFixture(): NodeJS.Dict<NetworkInterfaceInfo[]> {
  const info = (address: string, family: "IPv4" | "IPv6", internal: boolean): NetworkInterfaceInfo => {
    const base = { address, netmask: family === "IPv6" ? "ffff:ffff:ffff:ffff::" : "255.255.255.0", mac: "00:00:00:00:00:00", internal, cidr: `${address}/${family === "IPv6" ? 64 : 24}` }
    return family === "IPv6" ? { ...base, family: "IPv6", scopeid: 0 } : { ...base, family: "IPv4" }
  }
  return {
    eth0: [
      info("93.184.216.34", "IPv4", false),
      info("10.0.0.5", "IPv4", false),
      info("2606:2800:220:1:248:1893:25c8:1946", "IPv6", false),
      info("fe80::1", "IPv6", false),
    ],
    lo: [info("127.0.0.1", "IPv4", true), info("::1", "IPv6", true)],
  }
}

function responseFixture(): Record<string, InventoryCommandResult> {
  return {
    [CMD.ss]: {
      status: "ok",
      stdout: [
        "tcp LISTEN 0 4096 127.0.0.1:8080 0.0.0.0:*",
        "udp UNCONN 0 0 0.0.0.0:53 0.0.0.0:*",
        "tcp LISTEN 0 4096 [::]:443 [::]:*",
        'tcp LISTEN 0 4096 10.0.0.1:22 0.0.0.0:* users:(("ssh",pid=1,fd=3)) SECRET_SHOULD_NOT_APPEAR',
        "garbage SUPERSECRET_TOKEN",
      ].join("\n"),
    },
    [CMD.ps]: {
      status: "ok",
      stdout: [
        JSON.stringify({
          ID: "abc123def4567890",
          Names: "/web",
          Image: "nginx:1.27",
          State: "running",
          Status: "Up 2 hours",
          Labels:
            "traefik.http.routers.web.rule=Host(`app.example.com`) || HostSNI(`tls.example.com`),traefik.tcp.routers.other.rule=HostSNI(`db.example.com`),com.example.secret=DO_NOT_LEAK,com.example.rule=Host(`ignored.example.com`)",
        }),
        JSON.stringify({
          ID: "def456",
          Names: "/db",
          Image: "postgres:16",
          State: "exited",
          Status: "Exited (0)",
          Labels: "traefik.http.routers.db.rule=HostRegexp(`{subdomain}.example.com`),traefik.http.middlewares.x.headers=Authorization",
        }),
      ].join("\n"),
    },
    [CMD.compose]: {
      status: "ok",
      stdout: JSON.stringify([
        { Name: "stack1", Status: "running(2)", ConfigFiles: "/home/user/secret/docker-compose.yml" },
      ]),
    },
    [CMD.images]: {
      status: "ok",
      stdout: [
        JSON.stringify({ Repository: "nginx", Tag: "1.27", ID: "sha256:abc123", Size: "187MB", CreatedSince: "2 weeks ago" }),
        JSON.stringify({ Repository: "postgres", Tag: "16", ID: "sha256:def456", Size: "400MB" }),
      ].join("\n"),
    },
    [CMD.ufw]: {
      status: "ok",
      stdout: [
        "Status: active",
        "22/tcp                     ALLOW IN    Anywhere",
        "80,443/tcp                 ALLOW IN    Anywhere",
        "22/tcp (v6)                ALLOW IN    Anywhere (v6)",
        "5432/tcp                   DENY IN     10.0.0.0/8",
      ].join("\n"),
    },
    [CMD.nft]: {
      status: "ok",
      stdout: [
        "table inet filter {",
        "  chain input {",
        "    type filter hook input priority filter; policy drop;",
        "    tcp dport { 80, 443 } accept",
        "    ip saddr 10.0.0.0/8 tcp dport 8080 accept",
        "    tcp dport 22 drop",
        "  }",
        "}",
      ].join("\n"),
    },
    [CMD.iptables]: {
      status: "ok",
      stdout: [
        "-P INPUT ACCEPT",
        "-A INPUT -p tcp --dport 22 -j ACCEPT",
        "-A INPUT -s 10.0.0.0/8 -p tcp --dport 3306 -j ACCEPT",
        "-A INPUT -j DROP",
      ].join("\n"),
    },
  }
}

const CONFIG_PATH = "/etc/traefik/dynamic.yml"
const CONFIG_TEXT = [
  "http:",
  "  routers:",
  "    cfg:",
  '      rule: "Host(`config.example.com`) || Host(`www.example.com`)"',
  "    commented:",
  "      # rule: Host(`commented.example.com`)",
  "    sni:",
  "      rule: HostSNI(`tls.example.com`)",
  "  services:",
  "    password: SUPERSECRET_VALUE",
].join("\n")

describe("host inventory collector", () => {
  test("collects fixed-command inventory over sanitized, normalized sections only", async () => {
    const runner = new FakeRunner(responseFixture())
    const seenPaths: string[] = []
    const readConfigFile = (path: string): InventoryFileResult => {
      seenPaths.push(path)
      if (path === CONFIG_PATH) return { status: "ok", content: CONFIG_TEXT }
      return { status: "unavailable", content: "" }
    }
    const inventory = await collectHostInventory({
      runner,
      readConfigFile,
      networkInterfaces: interfacesFixture,
      resolveHost: async (hostname) => {
        if (hostname === "app.example.com") return ["93.184.216.34"]
        if (hostname === "config.example.com") return ["93.184.216.35"]
        return ["2001:db8::1"]
      },
      now: () => 12345,
    })

    expect(inventory.version).toBe(1)
    expect(inventory.generatedAt).toBe(12345)
    expect(inventory.truncated).toBe(false)
    expect(inventory.hostnames).toEqual({
      status: "ok",
      items: [
        "app.example.com",
        "config.example.com",
        "db.example.com",
        "tls.example.com",
        "www.example.com",
      ],
    })
    expect(inventory.ports.status).toBe("ok")
    expect(inventory.ports.items).toEqual([
      { protocol: "tcp", address: "127.0.0.1", port: 8080 },
      { protocol: "udp", address: "0.0.0.0", port: 53 },
      { protocol: "tcp", address: "[::]", port: 443 },
      { protocol: "tcp", address: "10.0.0.1", port: 22 },
    ])
    expect(inventory.firewall.status).toBe("ok")
    expect(inventory.firewall.items).toEqual(
      expect.arrayContaining([
        { tool: "ufw", action: "allow", protocol: "tcp", port: "22", source: "Anywhere", direction: "in" },
        { tool: "ufw", action: "allow", protocol: "tcp", port: "80,443", source: "Anywhere", direction: "in" },
        { tool: "nft", action: "allow", protocol: "tcp", port: "80,443" },
        { tool: "nft", action: "allow", protocol: "tcp", port: "8080", source: "10.0.0.0/8" },
        { tool: "iptables", action: "allow", protocol: "tcp", port: "22", chain: "INPUT" },
        { tool: "iptables", action: "allow", protocol: "tcp", port: "3306", source: "10.0.0.0/8", chain: "INPUT" },
      ]),
    )
    expect(inventory.firewall.items.every((rule) => rule.action === "allow")).toBe(true)
    expect(inventory.containers.status).toBe("ok")
    expect(inventory.containers.containers).toEqual([
      { id: "abc123def4567890", name: "web", image: "nginx:1.27", state: "running", status: "Up 2 hours" },
      { id: "def456", name: "db", image: "postgres:16", state: "exited", status: "Exited (0)" },
    ])
    expect(inventory.containers.stacks).toEqual([{ name: "stack1", status: "running(2)" }])
    expect(inventory.containers.images).toEqual([
      { repository: "nginx", tag: "1.27", id: "sha256:abc123", size: "187MB", created: "2 weeks ago" },
      { repository: "postgres", tag: "16", id: "sha256:def456", size: "400MB" },
    ])

    expect(inventory.network.status).toBe("ok")
    expect(inventory.network.publicAddresses).toEqual(["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"])
    const eth0 = inventory.network.interfaces.find((iface) => iface.name === "eth0")
    expect(eth0?.addresses).toEqual(
      expect.arrayContaining([
        { address: "93.184.216.34", family: "IPv4", scope: "public" },
        { address: "10.0.0.5", family: "IPv4", scope: "private" },
        { address: "2606:2800:220:1:248:1893:25c8:1946", family: "IPv6", scope: "public" },
        { address: "fe80::1", family: "IPv6", scope: "link_local" },
      ]),
    )
    expect(inventory.network.dns.map((entry) => entry.hostname)).toEqual(inventory.hostnames.items)
    expect(inventory.network.dns[0]).toEqual({ hostname: "app.example.com", status: "ok", addresses: ["93.184.216.34"] })

    // Fixed argv only, no shell/sudo/paths; bounded timeout and byte cap.
    expect(runner.requests.map((request) => request.argv.join(" "))).toEqual([
      CMD.ss,
      CMD.ps,
      CMD.compose,
      CMD.images,
      CMD.ufw,
      CMD.nft,
      CMD.iptables,
    ])
    for (const request of runner.requests) {
      expect(request.timeoutMs).toBe(INVENTORY_COMMAND_TIMEOUT_MS)
      expect(request.timeoutMs).toBeGreaterThanOrEqual(2000)
      expect(request.timeoutMs).toBeLessThanOrEqual(3000)
      expect(request.maxBytes).toBe(INVENTORY_COMMAND_MAX_BYTES)
      expect(request.argv.some((arg) => /^(sudo|sh|bash)$/.test(arg))).toBe(false)
    }
    expect(seenPaths).toEqual([...TRAEFIK_CONFIG_PATHS])

    // No raw config, labels, command output, paths, or secrets leave the collector.
    const serialized = JSON.stringify(inventory)
    for (const forbidden of [
      "DO_NOT_LEAK",
      "SUPERSECRET",
      "SECRET_SHOULD_NOT_APPEAR",
      "/home/user/secret",
      "ConfigFiles",
      "Labels",
      "Authorization",
      "ignored.example.com",
      "commented.example.com",
      "/etc/traefik",
    ]) {
      expect(serialized).not.toContain(forbidden)
    }
  })

  test("extracts only Host()/HostSNI() hostnames from config and Traefik router labels", () => {
    expect(extractHostnamesFromConfig(CONFIG_TEXT)).toEqual([
      "config.example.com",
      "www.example.com",
      "tls.example.com",
    ])
    expect(
      extractHostnamesFromDockerLabels(
        "traefik.http.routers.a.rule=Host(`a.example.com`),other.rule=Host(`b.example.com`),traefik.tcp.routers.c.rule=HostSNI(`c.example.com`)",
      ),
    ).toEqual(["a.example.com", "c.example.com"])
    expect(extractHostnamesFromDockerLabels("traefik.http.routers.a.rule=HostRegexp(`{x}.example.com`)")).toEqual([])
  })

  test("enforces list caps and the overall response cap", async () => {
    const manyPorts = Array.from(
      { length: INVENTORY_MAX_PORTS + 30 },
      (_, i) => `tcp LISTEN 0 4096 127.0.0.1:${1000 + i} 0.0.0.0:*`,
    ).join("\n")
    const manyContainers = Array.from({ length: INVENTORY_MAX_CONTAINERS + 15 }, (_, i) =>
      JSON.stringify({
        ID: `container-${i}`,
        Names: `/c-${i}`,
        Image: "image:latest",
        State: "running",
        Status: "Up",
        Labels: `traefik.http.routers.r${i}.rule=Host(\`host${i}.example.com\`)`,
      }),
    ).join("\n")
    const manyStacks = Array.from({ length: INVENTORY_MAX_STACKS + 10 }, (_, i) => ({
      Name: `stack-${i}`,
      Status: "running",
    }))
    const manyImages = Array.from({ length: INVENTORY_MAX_IMAGES + 10 }, (_, i) =>
      JSON.stringify({ Repository: `repo-${i}`, Tag: "latest", ID: `id-${i}`, Size: "1MB" }),
    ).join("\n")
    const manyRules = Array.from({ length: INVENTORY_MAX_FIREWALL_RULES + 50 }, (_, i) => `${1000 + i}/tcp ALLOW IN Anywhere`).join(
      "\n",
    )
    const runner = new FakeRunner({
      [CMD.ss]: { status: "ok", stdout: manyPorts },
      [CMD.ps]: { status: "ok", stdout: manyContainers },
      [CMD.compose]: { status: "ok", stdout: JSON.stringify(manyStacks) },
      [CMD.images]: { status: "ok", stdout: manyImages },
      [CMD.ufw]: { status: "ok", stdout: manyRules },
    })
    const inventory = await collectHostInventory({
      runner,
      readConfigFile: () => ({ status: "unavailable", content: "" }),
      networkInterfaces: () => {
        const result: NodeJS.Dict<NetworkInterfaceInfo[]> = {}
        for (let i = 0; i < 40; i++) {
          result[`iface-${i}`] = [
            {
              address: `10.0.0.${i + 1}`,
              netmask: "255.255.255.0",
              family: "IPv4",
              mac: "00:00:00:00:00:00",
              internal: false,
              cidr: `10.0.0.${i + 1}/24`,
            },
          ]
        }
        return result
      },
      resolveHost: async () => ["93.184.216.34"],
      dnsTimeoutMs: 50,
    })
    expect(inventory.truncated).toBe(true)
    expect(inventory.hostnames.items).toHaveLength(INVENTORY_MAX_HOSTNAMES)
    expect(inventory.hostnames.status).toBe("truncated")
    expect(inventory.ports.items).toHaveLength(INVENTORY_MAX_PORTS)
    expect(inventory.ports.status).toBe("truncated")
    expect(inventory.firewall.items).toHaveLength(INVENTORY_MAX_FIREWALL_RULES)
    expect(inventory.firewall.status).toBe("truncated")
    expect(inventory.containers.containers).toHaveLength(INVENTORY_MAX_CONTAINERS)
    expect(inventory.containers.stacks).toHaveLength(INVENTORY_MAX_STACKS)
    expect(inventory.containers.images).toHaveLength(INVENTORY_MAX_IMAGES)
    expect(inventory.containers.status).toBe("truncated")
    expect(inventory.network.interfaces).toHaveLength(32)
    expect(inventory.network.dns.length).toBeLessThanOrEqual(INVENTORY_MAX_DNS_LOOKUPS)
    expect(inventory.network.status).toBe("truncated")
    expect(Buffer.byteLength(JSON.stringify(inventory), "utf8")).toBeLessThanOrEqual(INVENTORY_RESPONSE_MAX_BYTES)
  })

  test("reports unavailable, permission_denied, and timeout sections with bounded DNS", async () => {
    const denied = await collectHostInventory({
      runner: new FakeRunner({
        [CMD.ss]: { status: "permission_denied", stdout: "" },
        [CMD.ps]: { status: "permission_denied", stdout: "" },
        [CMD.compose]: { status: "permission_denied", stdout: "" },
        [CMD.images]: { status: "permission_denied", stdout: "" },
        [CMD.ufw]: { status: "permission_denied", stdout: "" },
        [CMD.nft]: { status: "permission_denied", stdout: "" },
        [CMD.iptables]: { status: "permission_denied", stdout: "" },
      }),
      readConfigFile: () => ({ status: "permission_denied", content: "" }),
      networkInterfaces: () => {
        throw new Error("enumeration failed")
      },
    })
    expect(denied.hostnames.status).toBe("permission_denied")
    expect(denied.ports.status).toBe("permission_denied")
    expect(denied.firewall.status).toBe("permission_denied")
    expect(denied.containers.status).toBe("permission_denied")
    expect(denied.network.status).toBe("unavailable")

    const unavailable = await collectHostInventory({
      runner: new FakeRunner({}),
      readConfigFile: () => ({ status: "unavailable", content: "" }),
      networkInterfaces: interfacesFixture,
    })
    expect(unavailable.hostnames.status).toBe("unavailable")
    expect(unavailable.ports.status).toBe("unavailable")
    expect(unavailable.firewall.status).toBe("unavailable")
    expect(unavailable.containers.status).toBe("unavailable")

    const timeout = await collectHostInventory({
      runner: new FakeRunner({
        [CMD.ss]: { status: "timeout", stdout: "" },
        [CMD.ps]: { status: "timeout", stdout: "" },
        [CMD.compose]: { status: "timeout", stdout: "" },
        [CMD.images]: { status: "timeout", stdout: "" },
        [CMD.ufw]: { status: "timeout", stdout: "" },
        [CMD.nft]: { status: "timeout", stdout: "" },
        [CMD.iptables]: { status: "timeout", stdout: "" },
      }),
      readConfigFile: (path) =>
        path === CONFIG_PATH ? { status: "ok", content: "rule: Host(`slow.example.com`)" } : { status: "unavailable", content: "" },
      networkInterfaces: interfacesFixture,
      resolveHost: () => new Promise<string[]>(() => {}),
      dnsTimeoutMs: 10,
    })
    expect(timeout.hostnames.status).toBe("ok")
    expect(timeout.ports.status).toBe("timeout")
    expect(timeout.firewall.status).toBe("timeout")
    expect(timeout.containers.status).toBe("timeout")
    expect(timeout.network.dns).toEqual([{ hostname: "slow.example.com", status: "timeout", addresses: [] }])
    expect(timeout.network.status).toBe("timeout")

    const truncatedCommand = await collectHostInventory({
      runner: new FakeRunner({
        [CMD.ss]: { status: "truncated", stdout: "tcp LISTEN 0 4096 127.0.0.1:9090 0.0.0.0:*" },
      }),
      readConfigFile: () => ({ status: "unavailable", content: "" }),
      networkInterfaces: interfacesFixture,
    })
    expect(truncatedCommand.ports.status).toBe("truncated")
    expect(truncatedCommand.ports.items).toEqual([{ protocol: "tcp", address: "127.0.0.1", port: 9090 }])
  })
})

describe("real inventory command runner", () => {
  test("uses a minimal sanitized environment and never inherits process secrets", async () => {
    const previous = process.env["SENSUS_INVENTORY_TEST_SECRET"]
    process.env["SENSUS_INVENTORY_TEST_SECRET"] = "DO_NOT_LEAK_ENV"
    try {
      expect(Object.keys(INVENTORY_SAFE_ENV).sort()).toEqual(["LANG", "LC_ALL", "PATH"])
      expect(JSON.stringify(INVENTORY_SAFE_ENV)).not.toContain("DO_NOT_LEAK_ENV")
      const env = await realInventoryRunner.run({ argv: ["env"], timeoutMs: 1000, maxBytes: 4096 })
      expect(env.status).toBe("ok")
      expect(env.stdout).not.toContain("DO_NOT_LEAK_ENV")
      expect(env.stdout).toContain("LANG=C")
      expect(env.stdout).toContain("LC_ALL=C")
    } finally {
      if (previous === undefined) delete process.env["SENSUS_INVENTORY_TEST_SECRET"]
      else process.env["SENSUS_INVENTORY_TEST_SECRET"] = previous
    }
  })

  test("maps missing commands, kills on timeout, and caps output with a process kill", async () => {
    const missing = await realInventoryRunner.run({
      argv: ["sensus-inventory-no-such-command"],
      timeoutMs: 500,
      maxBytes: 1024,
    })
    expect(missing.status).toBe("unavailable")

    const started = performance.now()
    const timedOut = await realInventoryRunner.run({ argv: ["sleep", "5"], timeoutMs: 80, maxBytes: 1024 })
    const timeoutElapsed = performance.now() - started
    expect(timedOut.status).toBe("timeout")
    expect(timeoutElapsed).toBeLessThan(1500)

    const cappedStart = performance.now()
    const capped = await realInventoryRunner.run({ argv: ["yes", "x"], timeoutMs: 2000, maxBytes: 1024 })
    const capElapsed = performance.now() - cappedStart
    expect(capped.status).toBe("truncated")
    expect(Buffer.byteLength(capped.stdout, "utf8")).toBeLessThanOrEqual(1024)
    expect(capElapsed).toBeLessThan(1500)

    // A descendant holding stdout open must not outlive the bound or stall it.
    const dir = mkdtempSync(join(tmpdir(), "sensus-inventory-runner-"))
    try {
      const marker = join(dir, "orphan-marker")
      const descendants = await realInventoryRunner.run({
        argv: ["sh", "-c", `sleep 0.6; touch ${marker}`],
        timeoutMs: 100,
        maxBytes: 1024,
      })
      expect(descendants.status).toBe("timeout")
      await Bun.sleep(700)
      expect(await Bun.file(marker).exists()).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("config reader rejects symlinks/non-regular files and caps content", () => {
    const dir = mkdtempSync(join(tmpdir(), "sensus-inventory-cfg-"))
    try {
      const real = join(dir, "real.yml")
      writeFileSync(real, "rule: Host(`ok.example.com`)\n", "utf8")
      expect(readInventoryConfigFile(real)).toEqual({ status: "ok", content: "rule: Host(`ok.example.com`)\n" })
      const link = join(dir, "link.yml")
      symlinkSync(real, link)
      expect(readInventoryConfigFile(link)).toEqual({ status: "unavailable", content: "" })
      expect(readInventoryConfigFile(dir)).toEqual({ status: "unavailable", content: "" })
      const big = join(dir, "big.yml")
      writeFileSync(big, "x".repeat(INVENTORY_MAX_CONFIG_BYTES + 100), "utf8")
      const truncated = readInventoryConfigFile(big)
      expect(truncated.status).toBe("truncated")
      expect(Buffer.byteLength(truncated.content, "utf8")).toBe(INVENTORY_MAX_CONFIG_BYTES)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

function sampleInventory(): HostInventory {
  return {
    version: 1,
    generatedAt: 1,
    truncated: false,
    hostnames: { status: "ok", items: ["a.example.com"] },
    network: { status: "ok", interfaces: [], publicAddresses: [], dns: [] },
    ports: { status: "ok", items: [] },
    firewall: { status: "ok", items: [] },
    containers: { status: "ok", containers: [], stacks: [], images: [] },
  }
}

function brokerWith(policy: Partial<ReturnType<typeof defaultPolicy>>, collectInventory?: () => Promise<HostInventory>): RelayBroker {
  return new RelayBroker({
    policy: { ...defaultPolicy(), ...policy },
    discover: async () => ({ ok: false, code: "daemon_socket_missing", message: "not running", state: "stopped" }),
    dataDir: "/nonexistent-cloud-inventory",
    ...(collectInventory !== undefined ? { collectInventory } : {}),
  })
}

describe("host.inventory cloud op", () => {
  test("is allowlisted as view + inventory opt-in and takes no params", async () => {
    expect(TUNNEL_OP_NAMES).toContain("host.inventory")
    expect(tunnelOpSpec("host.inventory")).toEqual({ scope: "view", policyFlag: "inventory" })

    let calls = 0
    const sample = sampleInventory()
    const disabled = brokerWith({ scopes: ["view"], inventory: false }, async () => {
      calls += 1
      return sample
    })
    const refusal = await disabled.rpc("host.inventory", {})
    expect(refusal).toMatchObject({ ok: false, code: "inventory_disabled" })
    expect(refusal.message).toContain("sensus cloud scopes --inventory on")
    expect(calls).toBe(0)

    const noView = brokerWith({ scopes: [], inventory: true }, async () => {
      calls += 1
      return sample
    })
    expect(await noView.rpc("host.inventory", {})).toMatchObject({ ok: false, code: "scope_required" })
    expect(calls).toBe(0)

    const enabled = brokerWith({ scopes: ["view"], inventory: true }, async () => {
      calls += 1
      return sample
    })
    const result = await enabled.rpc("host.inventory", {})
    expect(result.ok).toBe(true)
    expect(result.result).toEqual(JSON.parse(JSON.stringify(sample)) as Record<string, unknown>)
    expect(calls).toBe(1)
    expect(await enabled.rpc("host.inventory", { path: "/etc/passwd" })).toMatchObject({
      ok: false,
      code: "invalid_request",
    })
    expect(calls).toBe(1)
  })
})
