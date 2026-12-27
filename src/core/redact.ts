/**
 * Secret redaction shared by every persistence and logging boundary
 * (docs/logging.md, docs/sessions.md, docs/extensions.md, docs/agent-tools.md).
 *
 * Pure, bounded, synchronous, never throws. Redaction is idempotent: applying
 * it to already-redacted text or values changes nothing and reports a zero
 * count, which lets `sensus scrub` and write boundaries skip clean records.
 *
 * Coverage:
 *   - PEM/PGP/OpenSSH private-key blocks
 *   - Bearer/Basic authorization values
 *   - URL credentials (`scheme://user:pass@host`)
 *   - secret-ish KEY=VALUE / JSON / query assignments
 *   - JWTs and common provider token shapes (GitHub/GitLab/Slack/AWS/GCP/
 *     OpenAI/Anthropic/Stripe/npm/PyPI/HuggingFace)
 *   - long high-entropy tokens, with allowlists for structural ids (UUID,
 *     ULID, hashes, run/call/client/instance/session/shell/stream ids)
 */

import { isRecord } from "./util.ts"

/** Marker substituted for every redacted span or value. */
export const REDACTED = "[redacted]"

/** Maximum object/array depth walked by `redactValue`. */
export const DEFAULT_REDACT_MAX_DEPTH = 8

const TRUNCATED = { $truncated: true } as const

/** Options shared by text and value redaction. */
export interface RedactOptions {
  /** Extra literal secret values to scrub wherever they occur. */
  extra?: readonly string[]
  /** Disable the generic high-entropy heuristic (explicit shapes still match). */
  entropy?: boolean
}

/** Options for structured value redaction. */
export interface RedactValueOptions extends RedactOptions {
  /** Maximum nested depth before replacing a value with `{ $truncated: true }`. */
  maxDepth?: number
  /** Exact key names whose values are never treated as secret-key assignments. */
  preserveKeys?: ReadonlySet<string>
}

/** Redacted text plus how many spans/values were replaced. */
export interface RedactTextResult {
  value: string
  count: number
}

/** Redacted value plus how many spans/values were replaced. */
export interface RedactValueResult<T> {
  value: T
  count: number
}

// ---- Key classification -------------------------------------------------------

/** Normalize a key to `snake_case` so camelCase and env names classify alike. */
export function normalizeKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase()
}

const EXACT_SENSITIVE_KEYS = new Set([
  "authorization",
  "proxy_authorization",
  "token",
  "bearer",
  "jwt",
  "secret",
  "client_secret",
  "secret_key",
  "secret_access_key",
  "aws_secret_access_key",
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "credential",
  "credentials",
  "api_key",
  "apikey",
  "x_api_key",
  "private_key",
  "privatekey",
  "cookie",
  "set_cookie",
  "session_cookie",
  "access_token",
  "refresh_token",
  "auth_token",
  "id_token",
  "session_token",
  "bearer_token",
  "api_token",
  "github_token",
  "slack_token",
  "npm_token",
  "aws_session_token",
  "tokens",
  "secrets",
  "api_keys",
  "apikeys",
  "passwords",
  "passwds",
  "passphrases",
  "private_keys",
  "client_secrets",
  "secret_keys",
  "secret_access_keys",
  "aws_secret_access_keys",
  "access_tokens",
  "refresh_tokens",
  "auth_tokens",
  "id_tokens",
  "session_tokens",
  "bearer_tokens",
  "api_tokens",
  "github_tokens",
  "slack_tokens",
  "npm_tokens",
  "aws_session_tokens",
  "cookies",
  "set_cookies",
  "session_cookies",
])

const SENSITIVE_SUFFIXES = [
  "_token",
  "_secret",
  "_password",
  "_passwd",
  "_passphrase",
  "_api_key",
  "_apikey",
  "_private_key",
  "_privatekey",
  "_credential",
  "_credentials",
  "_authorization",
  "_cookie",
  "_cookies",
  "_secrets",
  "_passwords",
  "_passwds",
  "_passphrases",
  "_private_keys",
  "_api_keys",
  "_apikeys",
  "_secret_keys",
  "_secret_access_keys",
  "_access_tokens",
  "_refresh_tokens",
  "_auth_tokens",
  "_id_tokens",
  "_session_tokens",
  "_bearer_tokens",
  "_api_tokens",
  "_github_tokens",
  "_slack_tokens",
  "_npm_tokens",
]

/** True when an object key's value is secret-ish and must be replaced whole. */
export function isSensitiveKey(key: string): boolean {
  const n = normalizeKey(key)
  if (n.length === 0) return false
  if (EXACT_SENSITIVE_KEYS.has(n)) return true
  for (const suffix of SENSITIVE_SUFFIXES) {
    if (n.endsWith(suffix)) return true
  }
  if (
    n.includes("_secret_") ||
    n.includes("_password_") ||
    n.includes("_passwd_") ||
    n.includes("_passphrase_") ||
    n.includes("_api_key_") ||
    n.includes("_apikey_")
  ) {
    return true
  }
  return false
}

const STRUCTURAL_ID_KEYS = new Set([
  "id",
  "ids",
  "session",
  "ses",
  "cursor",
  "next_cursor",
  "page_cursor",
  "sort_key",
])

/** True for structural identifier keys whose values must not be entropy-redacted. */
export function isStructuralIdKey(key: string): boolean {
  const n = normalizeKey(key)
  if (n.length === 0) return false
  if (STRUCTURAL_ID_KEYS.has(n)) return true
  if (n.endsWith("_id") || n.endsWith("_ids")) return true
  return false
}

// ---- Entropy helpers ----------------------------------------------------------

/** Shannon entropy in bits per character. */
export function shannonEntropy(text: string): number {
  if (typeof text !== "string" || text.length === 0) return 0
  const counts = new Map<string, number>()
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? ""
    counts.set(ch, (counts.get(ch) ?? 0) + 1)
  }
  let entropy = 0
  const len = text.length
  for (const count of counts.values()) {
    const p = count / len
    entropy -= p * Math.log2(p)
  }
  return entropy
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/
const HEX_RE = /^[0-9a-f]{16,}$/i
const SRI_RE = /^sha(?:1|224|256|384|512)-[A-Za-z0-9+/=]+$/i
const PREFIXED_ID_RE =
  /^(?:run|call|client|inst|instance|session|ses|shell|stream|request|req|trace|span|corr|correlation|msg|message|user|agent|job|tab|tool|toolu|event|evt|conversation|chat|file|asset|image|turn|item|resp|response|deployment|build|worker|task|order|invoice|subscription|customer|product|price|pi|node|edge|op|operation|step|action|tx|txn|conn|socket|lease|lock|nonce|salt|iv)[_-][A-Za-z0-9_-]{6,}$/i

/** True when a token shape is a structural identifier or hash, never a secret. */
export function isStructuralIdValue(token: string): boolean {
  if (typeof token !== "string" || token.length === 0) return false
  if (UUID_RE.test(token) || ULID_RE.test(token)) return true
  if (HEX_RE.test(token)) return true
  if (SRI_RE.test(token)) return true
  if (PREFIXED_ID_RE.test(token)) return true
  return false
}

/** Heuristic: does this token look like a long random secret? */
export function isHighEntropyToken(token: string): boolean {
  if (typeof token !== "string" || token.length < 24) return false
  if (isStructuralIdValue(token)) return false
  let hasLower = false
  let hasUpper = false
  let hasDigit = false
  let hasSymbol = false
  for (const ch of token) {
    if (ch >= "a" && ch <= "z") hasLower = true
    else if (ch >= "A" && ch <= "Z") hasUpper = true
    else if (ch >= "0" && ch <= "9") hasDigit = true
    else if (ch === "+" || ch === "/" || ch === "=") hasSymbol = true
  }
  if (!hasLower && !hasUpper) return false
  if (!hasDigit && !hasSymbol && !(hasLower && hasUpper && token.length >= 40)) return false
  const threshold = token.length >= 32 ? 4.2 : 4.4
  return shannonEntropy(token) >= threshold
}

/** Alias for callers that treat entropy as a single helper. */
export const entropy = shannonEntropy
/** Alias for the high-entropy-token predicate. */
export const isHighEntropy = isHighEntropyToken

// ---- Patterns -----------------------------------------------------------------

const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g
// Authorization headers with any scheme (Token, Digest, ApiKey, AWS4-…): the
// whole credential value is secret, not just the scheme word. Stops at quotes,
// commas, semicolons, braces/brackets/parens or newlines so surrounding shell
// commands/JSON text stay intact.
const AUTH_PARAM_HEADER_RE =
  /\b((?:Proxy-)?Authorization[ \t]*:[ \t]*)(?=[A-Za-z][A-Za-z0-9._-]*[ \t]+[A-Za-z][A-Za-z0-9_-]*=)(?:[A-Za-z][A-Za-z0-9._-]*[ \t]+)?(?:[A-Za-z][A-Za-z0-9_-]*=(?:"[^"\r\n]*"|[^\s,'"\r\n]+)[ \t]*,?[ \t]*)+/gi
const AUTH_HEADER_RE =
  /\b((?:Proxy-)?Authorization[ \t]*:[ \t]*)[A-Za-z][A-Za-z0-9._-]*(?:[ \t]+[^\s'"\r\n,;}\])]+)+/gi
const BEARER_RE = /\bBearer\s+([A-Za-z0-9._~+/=-]{6,})/gi
const BASIC_RE = /\bBasic\s+([A-Za-z0-9+/=]{8,})/gi
const URL_CREDS_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@]+(?::[^\s/@]*)?@)/gi
const JSON_PAIR_RE = /"((?:[^"\\]|\\.)*)"(\s*:\s*)"((?:[^"\\]|\\.)*)"/g
const JSON_PRIMITIVE_PAIR_RE =
  /"((?:[^"\\]|\\.)*)"(\s*:\s*)(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?![A-Za-z0-9_.])/g
const KEY_VALUE_RE =
  /(^|[^A-Za-z0-9_.-])(?=[A-Za-z0-9_.-]*(?:secret|token|password|passwd|pwd|passphrase|api[_-]?key|apikey|private[_-]?key|credential|authorization|cookie))([A-Za-z_][A-Za-z0-9_.-]*)(\s*(?:=|:(?!\/\/))\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\[redacted\]|[^\s,;&}\]"']+)/gi
const HIGH_ENTROPY_RE = /(^|[^A-Za-z0-9+_-])([A-Za-z0-9+_-]{24,}={0,2})(?![A-Za-z0-9+=_-])/g

const TOKEN_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{8,}\b/g, // OpenAI / Anthropic / Stripe-style
  /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g, // GitHub
  /\bgl(?:pat|ptt|rt|o|d|s|cbt)-[A-Za-z0-9_-]{16,}\b/g, // GitLab
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, // Slack
  /\bxapp-\d-[A-Za-z0-9-]{10,}\b/g, // Slack app token
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS access key id
  /\bAIza[0-9A-Za-z_-]{30,}\b/g, // Google API key
  /\bya29\.[0-9A-Za-z_-]{20,}\b/g, // Google OAuth access token
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, // JWT
  /\bnpm_[A-Za-z0-9]{20,}\b/g,
  /\bpypi-[A-Za-z0-9_-]{20,}\b/g,
  /\bhf_[A-Za-z0-9]{20,}\b/g,
]

function replaceMatches(
  input: string,
  re: RegExp,
  replacer: (match: RegExpExecArray) => string,
): { text: string; count: number } {
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`
  const rx = new RegExp(re.source, flags)
  let out = ""
  let last = 0
  let count = 0
  let m: RegExpExecArray | null
  while ((m = rx.exec(input)) !== null) {
    if (m[0].length === 0) {
      rx.lastIndex++
      continue
    }
    const replacement = replacer(m)
    if (replacement !== m[0]) count++
    out += input.slice(last, m.index) + replacement
    last = m.index + m[0].length
  }
  if (last === 0) return { text: input, count: 0 }
  out += input.slice(last)
  return { text: out, count }
}

function decodeJsonKey(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(`"${raw}"`)
    return typeof parsed === "string" ? parsed : raw
  } catch {
    return raw
  }
}

function precededByStructuralKey(text: string, offset: number): boolean {
  const start = Math.max(0, offset - 96)
  const before = text.slice(start, offset)
  const m = /(?:^|[^A-Za-z0-9_])(["']?)([A-Za-z_][A-Za-z0-9_.-]*)\1\s*[:=]\s*["']?$/.exec(before)
  return m !== null && isStructuralIdKey(m[2] ?? "")
}

function applyLiterals(text: string, extra: readonly string[] | undefined): { text: string; count: number } {
  if (extra === undefined || extra.length === 0) return { text, count: 0 }
  let out = text
  let count = 0
  for (const lit of extra) {
    if (typeof lit !== "string" || lit.length === 0 || lit === REDACTED) continue
    if (!out.includes(lit)) continue
    const parts = out.split(lit)
    count += parts.length - 1
    out = parts.join(REDACTED)
  }
  return { text: out, count }
}

/** Redact secrets in a string; returns the new text and replacement count. */
export function redactTextDetailed(input: string, options: RedactOptions = {}): RedactTextResult {
  if (typeof input !== "string" || input.length === 0) return { value: typeof input === "string" ? input : "", count: 0 }
  let text = input
  let count = 0
  const apply = (re: RegExp, replacer: (m: RegExpExecArray) => string): void => {
    const r = replaceMatches(text, re, replacer)
    text = r.text
    count += r.count
  }

  apply(PRIVATE_KEY_RE, () => REDACTED)
  apply(AUTH_PARAM_HEADER_RE, (m) => `${m[1] ?? ""}${REDACTED}`)
  apply(AUTH_HEADER_RE, (m) => `${m[1] ?? ""}${REDACTED}`)
  apply(BEARER_RE, (m) => {
    const token = m[1] ?? ""
    // "Bearer tokens"/"Bearer authentication" in prose is not a credential.
    if (/^[a-z]+$/.test(token) && token.length < 16) return m[0]
    return REDACTED
  })
  apply(BASIC_RE, (m) => {
    const token = m[1] ?? ""
    if (!/[A-Z0-9+/=]/.test(token)) return m[0]
    return REDACTED
  })
  apply(URL_CREDS_RE, (m) => `${m[1] ?? ""}${REDACTED}@`)
  for (const re of TOKEN_PATTERNS) apply(re, () => REDACTED)

  apply(JSON_PAIR_RE, (m) => {
    const keyRaw = m[1] ?? ""
    const key = decodeJsonKey(keyRaw)
    if (!isSensitiveKey(key)) return m[0]
    const value = m[3] ?? ""
    if (value === REDACTED) return m[0]
    return `"${keyRaw}"${m[2] ?? ""}"${REDACTED}"`
  })
  apply(JSON_PRIMITIVE_PAIR_RE, (m) => {
    const keyRaw = m[1] ?? ""
    const key = decodeJsonKey(keyRaw)
    if (!isSensitiveKey(key)) return m[0]
    return `"${keyRaw}"${m[2] ?? ""}"${REDACTED}"`
  })

  apply(KEY_VALUE_RE, (m) => {
    const key = m[2] ?? ""
    if (!isSensitiveKey(key)) return m[0]
    const value = m[4] ?? ""
    if (value === REDACTED) return m[0]
    if (value.length >= 2) {
      const first = value[0]
      const last = value[value.length - 1]
      if ((first === '"' || first === "'") && last === first) {
        if (value.slice(1, -1) === REDACTED) return m[0]
        return `${m[1] ?? ""}${key}${m[3] ?? ""}${first}${REDACTED}${first}`
      }
    }
    return `${m[1] ?? ""}${key}${m[3] ?? ""}${REDACTED}`
  })

  if (options.entropy !== false) {
    apply(HIGH_ENTROPY_RE, (m) => {
      const prefix = m[1] ?? ""
      const token = m[2] ?? ""
      const tokenOffset = m.index + prefix.length
      if (precededByStructuralKey(text, tokenOffset)) return m[0]
      if (!isHighEntropyToken(token)) return m[0]
      return `${prefix}${REDACTED}`
    })
  }

  const literal = applyLiterals(text, options.extra)
  text = literal.text
  count += literal.count
  return { value: text, count }
}

/** Redact secrets in a string (idempotent, bounded, never throws). */
export function redactText(input: string, options: RedactOptions = {}): string {
  return redactTextDetailed(input, options).value
}

/** True when a string contains anything the redactor would replace. */
export function containsSecret(text: string): boolean {
  if (typeof text !== "string" || text.length === 0) return false
  return redactTextDetailed(text).count > 0
}

function redactStringResult(
  input: string,
  options: { extra?: readonly string[]; entropy: boolean },
): RedactTextResult {
  return redactTextDetailed(input, { extra: options.extra, entropy: options.entropy })
}

interface ResolvedValueOptions {
  extra?: readonly string[]
  entropy: boolean
  maxDepth: number
  preserveKeys?: ReadonlySet<string>
}

function walkValue(
  value: unknown,
  depth: number,
  opts: ResolvedValueOptions,
  skipEntropyOnString: boolean,
): { value: unknown; count: number } {
  if (typeof value === "string") {
    const r = redactStringResult(value, { extra: opts.extra, entropy: opts.entropy && !skipEntropyOnString })
    return { value: r.value, count: r.count }
  }
  if (value === null || typeof value !== "object") return { value, count: 0 }
  if (depth >= opts.maxDepth) return { value: TRUNCATED, count: 0 }
  if (Array.isArray(value)) {
    let count = 0
    const out: unknown[] = []
    for (const item of value) {
      const r = walkValue(item, depth + 1, opts, skipEntropyOnString)
      out.push(r.value)
      count += r.count
    }
    return { value: out, count }
  }
  if (value instanceof Error) {
    const r = redactStringResult(String(value.stack ?? value.message), { extra: opts.extra, entropy: opts.entropy })
    return { value: r.value, count: r.count }
  }
  if (value instanceof Date) return { value: value.toISOString(), count: 0 }
  if (isRecord(value)) {
    let count = 0
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value)) {
      if (opts.preserveKeys?.has(key) !== true && isSensitiveKey(key)) {
        if (val === REDACTED) {
          out[key] = val
          continue
        }
        out[key] = REDACTED
        count++
        continue
      }
      const r = walkValue(val, depth + 1, opts, isStructuralIdKey(key))
      out[key] = r.value
      count += r.count
    }
    return { value: out, count }
  }
  return { value, count: 0 }
}

/** Redact secrets in a structured value (returns a cloned structure + count). */
export function redactValueDetailed<T>(value: T, options: RedactValueOptions = {}): RedactValueResult<T> {
  const maxDepth =
    options.maxDepth !== undefined && Number.isFinite(options.maxDepth) && options.maxDepth >= 0
      ? Math.floor(options.maxDepth)
      : DEFAULT_REDACT_MAX_DEPTH
  const resolved: ResolvedValueOptions = {
    extra: options.extra,
    entropy: options.entropy !== false,
    maxDepth,
    preserveKeys: options.preserveKeys,
  }
  const result = walkValue(value, 0, resolved, false)
  return { value: result.value as T, count: result.count }
}

/** Redact secrets in a structured value (cloned; bounded depth; never throws). */
export function redactValue<T>(value: T, options: RedactValueOptions = {}): T {
  return redactValueDetailed(value, options).value
}
