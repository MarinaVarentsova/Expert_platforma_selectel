/**
 * palata-rate-limit.js
 *
 * Bounded in-memory rate limiter for Палата production endpoints.
 * No Redis, no PostgreSQL, no external deps.
 *
 * Guarantees:
 *   - TTL per window
 *   - Periodic cleanup of expired entries
 *   - Hard cap of HARD_CAP keys; eviction on overflow (expired first, then oldest)
 *   - Stores only opaque keys — no PD, no request body, no tokens
 *   - First-block-per-window logging only (no log flood on attack)
 */

const HARD_CAP = 10_000;
const CLEANUP_INTERVAL_MS = 2 * 60 * 1000; // every 2 minutes

/** @type {Map<string, { count: number, expiresAt: number, firstBlockLogged: boolean }>} */
const store = new Map();

// Periodic cleanup — remove expired entries
const _cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of store) {
    if (entry.expiresAt <= now) store.delete(key);
  }
}, CLEANUP_INTERVAL_MS);

if (_cleanupTimer.unref) _cleanupTimer.unref();

/**
 * Evict entries if the store has hit the hard cap.
 * Strategy: delete expired first, then oldest insertion-order entries.
 */
function evictIfNeeded() {
  if (store.size < HARD_CAP) return;
  const now = Date.now();
  for (const [key, entry] of store) {
    if (entry.expiresAt <= now) store.delete(key);
    if (store.size < HARD_CAP) return;
  }
  // Still over cap — delete oldest by insertion order
  for (const key of store.keys()) {
    store.delete(key);
    if (store.size < HARD_CAP) return;
  }
}

/**
 * Check (and record) a rate-limit hit for the given key.
 *
 * @param {string}  key        Opaque string (e.g. "ip:<addr>", "u:<id>")
 * @param {number}  maxCount   Requests allowed per window
 * @param {number}  windowMs   Window duration in milliseconds
 * @returns {{ allowed: boolean, retryAfterMs: number }}
 */
export function checkLimit(key, maxCount, windowMs) {
  const now = Date.now();
  let entry = store.get(key);

  if (!entry || entry.expiresAt <= now) {
    evictIfNeeded();
    entry = { count: 0, expiresAt: now + windowMs, firstBlockLogged: false };
    store.set(key, entry);
  }

  entry.count += 1;

  if (entry.count > maxCount) {
    return { allowed: false, retryAfterMs: Math.max(0, entry.expiresAt - now) };
  }

  return { allowed: true, retryAfterMs: 0 };
}

/**
 * Safe client IP extraction for a single trusted reverse-proxy hop (Coolify/nginx).
 *
 * Coolify/nginx appends the real client IP to X-Forwarded-For.
 * Taking the LAST element is safe — it was added by our trusted proxy,
 * not by the client. A client sending "X-Forwarded-For: fake" only
 * results in "fake, real" and we still pick "real".
 *
 * Falls back to req.socket.remoteAddress if the header is absent.
 *
 * @param {import('express').Request} req
 * @returns {string}
 */
export function getClientIp(req) {
  const xff = req.headers["x-forwarded-for"];
  if (xff && typeof xff === "string") {
    const parts = xff.split(",").map(s => s.trim()).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return req.socket?.remoteAddress ?? "unknown";
}

/**
 * Russian plural form for minutes.
 * 1 → "1 минуту", 2–4 → "N минуты", 5+ → "N минут", 11–14 → "N минут"
 *
 * @param {number} n  Positive integer, minimum 1
 * @returns {string}
 */
export function pluralMinutes(n) {
  const abs = Math.abs(n);
  const mod10 = abs % 10;
  const mod100 = abs % 100;
  if (mod10 === 1 && mod100 !== 11) return `${n} минуту`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return `${n} минуты`;
  return `${n} минут`;
}

/**
 * Build the rate-limit 429 response body and Retry-After value.
 *
 * @param {number} retryAfterMs  Remaining milliseconds until window resets
 * @returns {{ body: object, retryAfterSeconds: number }}
 */
export function makeLimitResponse(retryAfterMs) {
  const retryAfterSeconds = Math.max(60, Math.ceil(retryAfterMs / 1000));
  const minutes = Math.max(1, Math.ceil(retryAfterMs / 60_000));
  return {
    body: {
      success: false,
      error: `Мы заботимся о безопасности пользователей, поэтому подключения временно ограничены. Попробуйте снова через ${pluralMinutes(minutes)}.`,
      retry_after_seconds: retryAfterSeconds,
    },
    retryAfterSeconds,
  };
}

/**
 * Log the first block event in a window for an endpoint.
 * Subsequent blocks in the same window are silent (no log flood).
 *
 * @param {string} key       The limiter key that was blocked
 * @param {string} endpoint  Short endpoint label ("ai-detect" | "create-request")
 */
export function logFirstBlock(key, endpoint) {
  const entry = store.get(key);
  if (!entry) return;
  if (entry.firstBlockLogged) return;
  entry.firstBlockLogged = true;
  // Log only the endpoint label — no PD, no full key, no body
  console.log("[PALATA_RATE_LIMIT] endpoint=" + endpoint);
}
