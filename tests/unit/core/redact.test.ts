import { describe, expect, test } from "bun:test"
import {
  REDACTED,
  containsSecret,
  isHighEntropyToken,
  isSensitiveKey,
  isStructuralIdKey,
  redactText,
  redactTextDetailed,
  redactValue,
  redactValueDetailed,
  shannonEntropy,
} from "../../../src/core/redact.ts"

describe("shared redactor: secret shapes", () => {
  test("secret assignments, auth headers, URL credentials, PEM blocks, JWTs and provider tokens are scrubbed", () => {
    const cases: Array<[string, string[]]> = [
      ["api_key=sk-abcdefghijklmnopqrstuvwx", ["sk-abcdefghijklmnopqrstuvwx"]],
      ['{"client_secret":"s3cr3t-value","note":"keep"}', ["s3cr3t-value"]],
      ["https://alice:pa55word@example.com/path?access_token=tok123&x=1", ["pa55word", "tok123"]],
      ["Authorization: Bearer topsecret-xyz", ["topsecret-xyz"]],
      ["authorization: bearer topsecret-xyz", ["topsecret-xyz"]],
      ["Authorization: Basic dXNlcjpwYXNz", ["dXNlcjpwYXNz"]],
      ["basic dXNlcjpwYXNz", ["dXNlcjpwYXNz"]],
      ["Authorization: Token abcdef1234567890", ["abcdef1234567890"]],
      [
        "Proxy-Authorization: Digest username=\"mufasa\", response=\"deadbeef\"",
        ["mufasa", "deadbeef"],
      ],
      [
        "Authorization: AWS4-HMAC-SHA256 Credential=AKIA/2026/eu, SignedHeaders=host;x, Signature=deadbeef",
        ["AKIA/2026/eu", "deadbeef"],
      ],
      ["//registry.npmjs.org/:_authToken=abc123", ["abc123"]],
      ['{"token": 123456789, "password": false, "ok": true}', ["123456789"]],
      ["-----BEGIN OPENSSH PRIVATE KEY-----\nMIIEow\n-----END OPENSSH PRIVATE KEY-----", ["MIIEow"]],
      ["jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop", ["eyJhbGciOiJIUzI1NiJ9"]],
      ["ghp_abcdefghijklmnopqrstuvwxyz1234", ["ghp_abcdefghijklmnopqrstuvwxyz1234"]],
      ["glpat-abcdefghijklmnopqrstuvwxyz1234", ["glpat-abcdefghijklmnopqrstuvwxyz1234"]],
      ["xoxb-1234567890-abcdefghij", ["xoxb-1234567890-abcdefghij"]],
      ["AKIAIOSFODNN7EXAMPLE", ["AKIAIOSFODNN7EXAMPLE"]],
      ["AIzaSyA12345678901234567890123456789012", ["AIzaSyA12345678901234567890123456789012"]],
    ]
    for (const [input, secrets] of cases) {
      const out = redactText(input)
      expect(out).toContain(REDACTED)
      for (const secret of secrets) expect(out).not.toContain(secret)
    }
    // Surrounding prose survives.
    expect(redactText("calling with Bearer abc.def-123 done")).toBe("calling with [redacted] done")
    // Redacting text that is itself JSON keeps it parseable.
    const inline = JSON.parse(
      redactText('{"client_secret":"s3cr3t","token":123,"nested":{"password":"pw"},"ok":true}'),
    ) as Record<string, unknown>
    expect(inline).toEqual({
      client_secret: "[redacted]",
      token: "[redacted]",
      nested: { password: "[redacted]" },
      ok: true,
    })
    // Shell-wrapped headers stop at the closing quote, preserving the command.
    expect(redactText("curl -H 'Authorization: Token abcdef' https://example.test")).toBe(
      "curl -H 'Authorization: [redacted]' https://example.test",
    )
  })

  test("long high-entropy tokens are redacted but structural ids, hashes and normal text are not", () => {
    const secret = "AbCdEfGhIjKlMnOpQrStUvWxYz123456"
    expect(isHighEntropyToken(secret)).toBe(true)
    expect(isSensitiveKey("promptTokens")).toBe(false)
    expect(isSensitiveKey("access_token")).toBe(true)
    expect(isSensitiveKey("client_secret")).toBe(true)
    expect(isSensitiveKey("apiKey")).toBe(true)
    expect(isSensitiveKey("usage")).toBe(false)
    expect(isStructuralIdKey("runId")).toBe(true)
    expect(isStructuralIdKey("client_id")).toBe(true)
    expect(shannonEntropy("aaaaaaaa")).toBe(0)

    expect(redactText(`random ${secret} end`)).toBe("random [redacted] end")
    for (const benign of [
      "the port is 2222 and the build is green",
      "commit 3f786850e387550fdab836ed7e6dc881de23001b",
      "id 550e8400-e29b-41d4-a716-446655440000",
      "ulid 01J8Z6M6Y3Q7V9K2N4P6R8T0W2",
      `runId=${secret}`,
      `client_id: "${secret}"`,
      "sha512-abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/==",
      "Bearer tokens are common in HTTP",
      "Basic authentication is standard",
      "/tmp/sensus-chatloop-home-Ab3xY9/child-write.txt",
    ]) {
      expect(redactText(benign)).toBe(benign)
    }
  })

  test("redaction is idempotent and reports zero work on a second pass", () => {
    const input = "token=abc123 https://u:p@host/x?api_key=sk-abcdefghijklmnop " + "AbCdEfGhIjKlMnOpQrStUvWxYz123456"
    const once = redactTextDetailed(input)
    expect(once.count).toBeGreaterThan(0)
    const twice = redactTextDetailed(once.value)
    expect(twice.value).toBe(once.value)
    expect(twice.count).toBe(0)
    expect(redactText(once.value)).toBe(once.value)
  })

  test("extra literal secrets are scrubbed and containsSecret reflects the detector", () => {
    expect(redactText("value is hunter2-literal here", { extra: ["hunter2-literal"] })).toBe("value is [redacted] here")
    expect(containsSecret("key sk-abcdefghijklmnopqrstuvwx")).toBe(true)
    expect(containsSecret("nothing secret in this sentence")).toBe(false)
  })
})

describe("shared redactor: values", () => {
  test("sensitive keys and nested strings are redacted; structural ids and usage fields survive", () => {
    const src = {
      authorization: "Bearer abc.def-123",
      token: "abc",
      apiKey: "sk-abcdefghijklmnop",
      promptTokens: 12,
      totalTokens: 15,
      session: "ses_abc",
      instanceId: "01J8Z6M6Y3Q7V9K2N4P6R8T0W2",
      runId: "AbCdEfGhIjKlMnOpQrStUvWxYz123456",
      ids: ["AbCdEfGhIjKlMnOpQrStUvWxYz123456"],
      note: "token=abc123",
      tokens: ["abc", "def"],
      apiKeys: ["sk-abcdefghijklmnop"],
      nested: { password: "p", list: ["ok", "Bearer topsecret-xyz"] },
    }
    const r = redactValueDetailed(src)
    expect(r.count).toBeGreaterThan(0)
    expect(r.value.authorization).toBe(REDACTED)
    expect(r.value.token).toBe(REDACTED)
    expect(r.value.apiKey).toBe(REDACTED)
    expect(r.value.promptTokens).toBe(12)
    expect(r.value.totalTokens).toBe(15)
    expect(r.value.session).toBe("ses_abc")
    expect(r.value.instanceId).toBe("01J8Z6M6Y3Q7V9K2N4P6R8T0W2")
    expect(r.value.runId).toBe("AbCdEfGhIjKlMnOpQrStUvWxYz123456")
    expect(r.value.ids).toEqual(["AbCdEfGhIjKlMnOpQrStUvWxYz123456"])
    expect(r.value.note).toBe("token=[redacted]")
    expect(r.value.tokens as unknown).toBe(REDACTED)
    expect(r.value.apiKeys as unknown).toBe(REDACTED)
    expect(r.value.nested.password).toBe(REDACTED)
    expect(r.value.nested.list).toEqual(["ok", "[redacted]"])
    // Input is not mutated.
    expect(src.token).toBe("abc")
    // Second pass is a no-op.
    const again = redactValueDetailed(r.value)
    expect(again.value).toEqual(r.value)
    expect(again.count).toBe(0)
  })

  test("depth is bounded and sensitive keys replace whole nested values", () => {
    let deep: Record<string, unknown> = { token: "abc" }
    for (let i = 0; i < 12; i++) deep = { child: deep }
    const out = redactValue(deep) as Record<string, unknown>
    expect(JSON.stringify(out)).toContain('"$truncated":true')
    const creds = redactValue({ credentials: { username: "u", password: "p" } }) as unknown as {
      credentials: unknown
    }
    expect(creds).toEqual({ credentials: REDACTED })
  })
})
