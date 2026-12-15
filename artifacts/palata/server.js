import { pilotPrivacy } from "./lib/pilot-privacy.js";
import express from "express";
import {enroll} from "./lib/enroll.js";
import { pilotRouter } from "./lib/pilot-router.js";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { randomUUID } from "crypto";
import {
  isValidUuid,
  anonymizedEmail,
  collectUserDataSummary,
  anonymizeCustomer,
  anonymizeExpert,
} from "./lib/admin-pd-delete.js";
import pg from "pg";
import { detectDirection, KNOWLEDGE_BASE_ENTRIES, checkLocalMarkers, CONSTRUCTION_DIRECTION_NAME, CONFIDENCE_THRESHOLD } from "@workspace/ai-detect";
import { checkLimit, getClientIp, makeLimitResponse, logFirstBlock } from "./lib/palata-rate-limit.js";
import { guardDecline, guardTakeWork, guardExpertProposeDate, guardDeclineStartDate, guardCompleteWork, guardCustomerComplete, guardCustomerCancel } from "./lib/request-guards.js";
const { Pool } = pg;

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT ?? "3000");
if (!process.env.AUTH_SERVICE_URL) {
  console.error("[FATAL] AUTH_SERVICE_URL environment variable is not set. Set it to the HTTPS URL of the auth service before starting.");
  process.exit(1);
}
const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL.replace(/\/$/, "");
const STATIC_DIR = path.resolve(__dirname, "dist/public");
const PALATA_DATABASE_URL = process.env.PALATA_DATABASE_URL ?? "";

if (!PALATA_DATABASE_URL) {
  console.warn(
    "[PALATA-USER] PALATA_DATABASE_URL env var not set — /api/palata/users/me will return 503",
  );
}

console.log(
  "[AI-PROD] AI_GATEWAY_TOKEN at startup:",
  process.env.AI_GATEWAY_TOKEN ? "present" : "missing",
);

let dbConfig = null;
if (PALATA_DATABASE_URL) {
  try {
    const parsed = new URL(PALATA_DATABASE_URL);
    dbConfig = {
      host: parsed.hostname,
      database: parsed.pathname.replace(/^\//, ""),
    };
  } catch (err) {
    console.error("[PALATA-USER] failed to parse PALATA_DATABASE_URL", { error: String(err) });
  }
}

// TODO: replace rejectUnauthorized:false with Selectel CA certificate
const palataPool = PALATA_DATABASE_URL
  ? new Pool({
      connectionString: process.env.PALATA_DATABASE_URL,
      ssl: {
        rejectUnauthorized: false,
      },
    })
  : null;
const pool = palataPool;

// ── Construction direction cache ──────────────────────────────────────────────
// Resolved once from DB; never changes at runtime.
let _constructionDirCache = null;

async function getConstructionDirection(poolInstance) {
  if (_constructionDirCache) return _constructionDirCache;
  if (!poolInstance) return null;
  const client = await poolInstance.connect();
  try {
    const { rows } = await client.query(
      `SELECT id, name, is_active
         FROM public.palata_expertise_directions
        WHERE name = $1
        LIMIT 1`,
      [CONSTRUCTION_DIRECTION_NAME],
    );
    if (rows.length > 0 && rows[0].is_active) {
      _constructionDirCache = rows[0];
    }
    return _constructionDirCache ?? null;
  } finally {
    client.release();
  }
}

const app = express();

// ── Security headers baseline ─────────────────────────────────────────────────
// Applied to every response before any route handler.
// CSP: skipped — Vite bundles inline scripts/styles; a correct CSP requires
//   nonce injection at build time. Not safe to add blindly.
// HSTS: skipped — TLS termination is handled by Coolify/Traefik upstream;
//   enabling HSTS in the app layer without confirming the full chain risks
//   breaking non-HTTPS dev environments.
// X-Frame-Options SAMEORIGIN (not DENY) — the frontend embeds iframes
//   (palata-promo player on Home, payment/docs frame on Register).

app.disable("x-powered-by"); // removes "X-Powered-By: Express" header

app.use((_req, res, next) => {
  // Prevent MIME-type sniffing — browsers must respect Content-Type
  res.setHeader("X-Content-Type-Options", "nosniff");

  // Allow framing from same origin only (iframes used in Home + Register pages)
  res.setHeader("X-Frame-Options", "SAMEORIGIN");

  // Only send origin when navigating cross-origin; full referrer on same-origin
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");

  // Disable access to sensitive device APIs not used by this app
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");

  // Isolate the browsing context to prevent cross-origin opener attacks
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");

  // Prevent cross-origin reads of same-origin resources
  // Safe here: all resources (static + API) are served from the same origin
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");

  next();
});

// Route-aware JSON body parser.
// The two user-facing POST endpoints that accept untrusted input get a strict
// 64 KB cap applied BEFORE any handler runs and BEFORE the JSON is allocated.
// All other endpoints keep the existing 50 MB limit unchanged.
const PROTECTED_BODY_PATHS = new Set([
  "/api/palata/enroll",
  "/api/palata/check-expert",
  "/api/ai-detect-direction",
  "/api/palata/requests",
]);
app.use((req, res, next) => {
  const limit = PROTECTED_BODY_PATHS.has(req.path) ? "64kb" : "50mb";
  express.json({ limit })(req, res, next);
});

// Intercept body-too-large errors from the parser above and return our own
// JSON (no Express internals, no stack trace visible to the client).
app.use((err, req, res, next) => {
  if (err.status === 413 || err.type === "entity.too.large") {
    return res.status(413).json({ success: false, error: "Размер запроса превышает допустимый." });
  }
  next(err);
});

// ── Upstream timeout helpers ────────────────────────────────────────────────────
// Added to prevent Palata backend from holding connections/slots when an upstream
// service (Auth Service, AI Gateway) hangs.

/** Thrown when an upstream service doesn't respond within the configured timeout. */
class UpstreamTimeoutError extends Error {
  constructor(service, userMessage) {
    super(`[PALATA_UPSTREAM_TIMEOUT] service=${service}`);
    this.name = "UpstreamTimeoutError";
    this.service = service;
    this.userMessage = userMessage;
  }
}

/**
 * fetch() with AbortController timeout.
 * Throws UpstreamTimeoutError (not AbortError) on timeout — callers can distinguish it.
 * Timer is always cleared in finally — no timer leak after success/error.
 * @param {string} url
 * @param {RequestInit} init
 * @param {number} ms  timeout in milliseconds
 * @param {string} service  e.g. "auth" or "ai-gateway"
 * @param {string} userMessage  safe message to surface in HTTP 503 response
 */
async function fetchWithTimeout(url, init, ms, service, userMessage) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (err.name === "AbortError") {
      console.warn(`[PALATA_UPSTREAM_TIMEOUT] service=${service}`);
      throw new UpstreamTimeoutError(service, userMessage);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Auth Service /api/auth/me with 5-second timeout.
 * Throws UpstreamTimeoutError if Auth Service doesn't respond in time.
 * @param {string} token  Bearer token value (without "Bearer " prefix)
 */
function fetchAuthMe(token) {
  return fetchWithTimeout(
    `${AUTH_SERVICE_URL}/api/auth/me`,
    {
      method: "GET",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    },
    5_000,
    "auth",
    "Сервис временно недоступен. Мы уже работаем над исправлением.",
  );
}

async function proxyAuthRequest(req, res) {
  const hasAuthHeader = Boolean(req.headers["authorization"]);

  console.log("[AUTH-PROXY] incoming", {
    method: req.method,
    originalUrl: req.originalUrl,
    path: req.path,
    hasAuthorizationHeader: hasAuthHeader,
    contentType: req.headers["content-type"] ?? null,
  });

  const qs = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
  const upstreamUrl = `${AUTH_SERVICE_URL}${req.originalUrl.split("?")[0]}${qs}`;


  const headers = { "Content-Type": "application/json" };
  if (process.env.PSE_LIVE === "1") headers["X-Forwarded-For"] = getClientIp(req);
  const auth = req.headers["authorization"];
  if (auth) headers["Authorization"] = auth;

  const init = {
    method: req.method,
    headers,
  };

  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
    init.body = JSON.stringify(req.body ?? {});
  }

  let upstream;
  try {
    upstream = await fetchWithTimeout(upstreamUrl, init, 5_000, "auth", "Сервис временно недоступен. Мы уже работаем над исправлением.");
  } catch (err) {
    if (err instanceof UpstreamTimeoutError) {
      console.warn("[AUTH-PROXY] timeout forwarding to auth service");
      res.status(503).json({ success: false, error: err.userMessage });
      return;
    }
    const stack = err instanceof Error ? err.stack : String(err);
    console.error("[AUTH-PROXY] ERROR stack =", stack);
    res.status(502).json({ success: false, error: "Сервис временно недоступен. Мы уже работаем над исправлением." });
    return;
  }

  const upstreamContentType = upstream.headers.get("content-type") ?? "";
  console.log("[AUTH-PROXY] upstream response", {
    status: upstream.status,
    contentType: upstreamContentType,
  });

  const rawText = await upstream.text();

  let body;
  const isJson = upstreamContentType.includes("application/json");
  if (isJson) {
    try {
      body = JSON.parse(rawText);
    } catch (err) {
      console.error("[AUTH-PROXY] upstream declared JSON but failed to parse", {
        error: String(err),
        preview: rawText.slice(0, 500),
      });
      body = rawText;
    }
  } else {
    body = rawText;
  }

  if (!isJson || upstream.status >= 400) {
    console.error("[AUTH-PROXY] upstream body preview =", rawText.slice(0, 500));
  }

  if (isJson) {
    res.status(upstream.status).json(body);
  } else {
    res.status(upstream.status).type(upstreamContentType || "text/plain").send(body);
  }
}

if (process.env.NODE_ENV !== "production") {
app.get("/api/debug/auth-proxy", (_req, res) => {
  res.json({
    ok: true,
    service: "palata-production-server",
    version: "palata-prod-server-2026-07-09-1",
    upstream: AUTH_SERVICE_URL,
    hasUpstream: Boolean(AUTH_SERVICE_URL),
  });
});

app.get("/api/debug/palata-db", (_req, res) => {
  res.json({
    ok: true,
    service: "palata-production-server",
    hasDatabaseUrl: Boolean(PALATA_DATABASE_URL),
    db: dbConfig,
    sslRejectUnauthorized: false,
  });
});

app.get("/api/debug/palata-users-schema", async (_req, res) => {
  if (!pool) {
    res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" });
    return;
  }

  try {
    const result = await pool.query(
      `SELECT column_name, data_type
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'palata_users'
       ORDER BY ordinal_position`,
    );
    res.json({ success: true, columns: result.rows });
  } catch (err) {
    console.error("[PALATA-USER] DB ERROR", {
      message: err.message,
      code: err.code,
      detail: err.detail,
      hint: err.hint,
      position: err.position,
      schema: err.schema,
      table: err.table,
      column: err.column,
      constraint: err.constraint,
      stack: err.stack,
    });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
});

app.get("/api/debug/palata-cert-import-schema", async (_req, res) => {
  if (!pool) {
    res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" });
    return;
  }

  try {
    const result = await pool.query(
      `SELECT
         table_name,
         column_name,
         data_type,
         udt_name,
         is_nullable,
         column_default
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name IN ('palata_certificates_import', 'palata_certificate_import_logs')
       ORDER BY table_name, ordinal_position`,
    );
    const byTable = { palata_certificates_import: [], palata_certificate_import_logs: [] };
    for (const row of result.rows) {
      if (byTable[row.table_name]) {
        byTable[row.table_name].push({
          column_name: row.column_name,
          data_type: row.data_type,
          udt_name: row.udt_name,
          is_nullable: row.is_nullable,
          column_default: row.column_default,
        });
      }
    }
    res.json({ success: true, tables: byTable });
  } catch (err) {
    console.error("[CERT-IMPORT] DB ERROR", {
      message: err.message,
      code: err.code,
      detail: err.detail,
      hint: err.hint,
      position: err.position,
      schema: err.schema,
      table: err.table,
      column: err.column,
      constraint: err.constraint,
      stack: err.stack,
    });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
});
} // end: NODE_ENV !== "production" debug routes

if (process.env.PSE_LIVE === "1") enroll(app,pool,AUTH_SERVICE_URL,requireAuth);
app.all(/^\/api\/auth(\/.*)?$/, (req, res) => {
  proxyAuthRequest(req, res).catch((err) => {
    const stack = err instanceof Error ? err.stack : String(err);
    console.error("[AUTH-PROXY] ERROR stack =", stack);
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

async function handlePalataUserMe(req, res) {
  console.log("[PALATA-USER] /api/palata/users/me start");

  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  console.log("[PALATA-USER] token exists", hasToken);

  if (!hasToken) {
    res.status(401).json({ success: false, error: "MISSING_TOKEN" });
    return;
  }

  const token = authHeader.slice(7);

  let meBody;
  let meStatus;
  try {
    const meRes = await fetchAuthMe(token);
    meStatus = meRes.status;
    const meText = await meRes.text();
    try {
      meBody = JSON.parse(meText);
    } catch {
      meBody = null;
    }
  } catch (err) {
    console.error("[PALATA-USER] auth /me request failed", { error: String(err) });
    res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
    return;
  }

  if (meStatus !== 200 || !meBody || meBody.success !== true) {
    console.log("[PALATA-USER] auth /me result", { user_id: null, email: null, status: meStatus });
    res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    return;
  }

  console.log("[PALATA-USER] auth /me result", { user_id: meBody.user?.id, email: meBody.user?.email });

  if (!meBody.user?.id) {
    res.status(401).json({ success: false, error: "INVALID_AUTH_USER" });
    return;
  }

  if (!pool) {
    console.error("[PALATA-USER] not found reason = PALATA_DATABASE_URL not configured");
    res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" });
    return;
  }

  console.log("[PALATA-USER] db query palata_users by id", { userId: meBody.user.id });

  let result;
  try {
    result = await pool.query(
      `SELECT id, email, full_name, phone, role, is_active
       FROM public.palata_users
       WHERE id = $1
         AND is_active = true
       LIMIT 1`,
      [meBody.user.id],
    );
  } catch (err) {
    console.error("[PALATA-USER] DB ERROR", {
      message: err.message,
      code: err.code,
      detail: err.detail,
      hint: err.hint,
      position: err.position,
      schema: err.schema,
      table: err.table,
      column: err.column,
      constraint: err.constraint,
      stack: err.stack,
    });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
    return;
  }

  const row = result.rows[0];

  if (!row) {
    console.log("[PALATA-USER] not found reason = no active palata_users row for id", { userId: meBody.user.id });
    res.status(404).json({ success: false, error: "PALATA_USER_NOT_FOUND" });
    return;
  }

  console.log("[PALATA-USER] found", { id: row.id, role: row.role, is_active: row.is_active });

  res.status(200).json({
    success: true,
    user: {
      id: row.id,
      email: row.email,
      full_name: row.full_name,
      role: row.role,
      is_active: row.is_active,
    },
  });
}

app.get("/api/palata/users/me", (req, res) => {
  handlePalataUserMe(req, res).catch((err) => {
    const stack = err instanceof Error ? err.stack : String(err);
    console.error("[PALATA-USER] ERROR stack =", stack);
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── GET /api/palata/users?ids=id1,id2,... ────────────────────────────────────
// Returns id, email, full_name, phone, role, is_active for requested IDs.
// Access rules:
//   admin  → any IDs
//   non-admin → own ID always; other IDs only when connected via requests/matches
async function handleUsersList(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }

  // ── Auth ─────────────────────────────────────────────────────────────────
  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);

  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[USERS] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const callerId = meBody.user.id;

  // ── Parse requested IDs ───────────────────────────────────────────────────
  const idsRaw = typeof req.query?.ids === "string" ? req.query.ids.trim() : "";
  const requestedIds = idsRaw ? idsRaw.split(",").map(s => s.trim()).filter(Boolean) : [];
  if (requestedIds.length === 0) {
    return res.status(400).json({ success: false, error: "MISSING_IDS" });
  }

  console.log("[USERS] list", { callerId, requestedCount: requestedIds.length });

  try {
    // ── Caller's role ─────────────────────────────────────────────────────
    const callerRow = (await pool.query(
      `SELECT role FROM public.palata_users WHERE id = $1 LIMIT 1`,
      [callerId],
    )).rows[0];
    const callerRole = callerRow?.role ?? null;

    let allowedIds;
    if (callerRole === "admin") {
      allowedIds = requestedIds;
    } else {
      // Own ID is always allowed
      const ownIds    = requestedIds.filter(id => id === callerId);
      const otherIds  = requestedIds.filter(id => id !== callerId);

      if (otherIds.length === 0) {
        allowedIds = ownIds;
      } else {
        // Cross-table check: only IDs the caller participates with
        // (as expert or customer in requests/matches)
        const verifiedRows = (await pool.query(
          `SELECT DISTINCT uid FROM (
             SELECT customer_id AS uid FROM public.palata_requests
               WHERE assigned_expert_id = $1 AND customer_id = ANY($2)
             UNION
             SELECT assigned_expert_id AS uid FROM public.palata_requests
               WHERE customer_id = $1 AND assigned_expert_id = ANY($2)
             UNION
             SELECT r.customer_id AS uid
               FROM public.palata_request_matches rm
               JOIN public.palata_requests r ON r.id = rm.request_id
               WHERE rm.expert_id = $1 AND r.customer_id = ANY($2)
             UNION
             SELECT rm.expert_id AS uid
               FROM public.palata_request_matches rm
               JOIN public.palata_requests r ON r.id = rm.request_id
               WHERE r.customer_id = $1 AND rm.expert_id = ANY($2)
           ) t`,
          [callerId, otherIds],
        )).rows;

        const verifiedSet = new Set(verifiedRows.map(r => r.uid));
        allowedIds = [...ownIds, ...otherIds.filter(id => verifiedSet.has(id))];
      }
    }

    if (allowedIds.length === 0) {
      return res.json({ success: true, rows: [] });
    }

    // ── Fetch user rows ───────────────────────────────────────────────────
    const { rows } = await pool.query(
      `SELECT id, email, full_name, phone, role, is_active
       FROM public.palata_users WHERE id = ANY($1)`,
      [allowedIds],
    );

    console.log("[USERS] success", { callerId, returned: rows.length });
    return res.json({ success: true, rows });
  } catch (err) {
    console.error("[USERS] error", { stack: err.stack });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

app.get("/api/palata/users", (req, res) => {
  handleUsersList(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[USERS] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── PUT /api/palata/users/me ──────────────────────────────────────────────────
// Updates full_name and phone for the authenticated user.
// user_id is always taken from auth/me — never from request body.
async function handleUpdateMe(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }

  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);

  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[USERS/ME] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const userId = meBody.user.id;
  const { full_name = null, phone = null } = req.body ?? {};

  console.log("[USERS/ME] update", { userId });

  try {
    const { rows } = await pool.query(
      `UPDATE public.palata_users
       SET full_name = $1, phone = $2, updated_at = now()
       WHERE id = $3
       RETURNING id, email, full_name, phone, role, is_active`,
      [full_name ?? null, phone ?? null, userId],
    );
    if (rows.length === 0) return res.status(404).json({ success: false, error: "USER_NOT_FOUND" });
    console.log("[USERS/ME] updated", { userId });
    return res.json({ success: true, user: rows[0] });
  } catch (err) {
    console.error("[USERS/ME] error", { stack: err.stack });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

app.put("/api/palata/users/me", (req, res) => {
  handleUpdateMe(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[USERS/ME] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── PUT /api/palata/admin/users/:userId ───────────────────────────────────────
// Admin-only: updates full_name and phone for any user by ID.
async function handleAdminUpdateUser(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }

  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);

  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[ADMIN/USERS] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const callerId = meBody.user.id;

  // Role check
  const callerRow = (await pool.query(
    `SELECT role FROM public.palata_users WHERE id = $1 LIMIT 1`,
    [callerId],
  )).rows[0];
  if (callerRow?.role !== "admin") {
    return res.status(403).json({ success: false, error: "FORBIDDEN" });
  }

  const targetUserId = req.params.userId;
  const { full_name = null, phone = null } = req.body ?? {};

  console.log("[ADMIN/USERS] update", { callerId, targetUserId });

  try {
    const { rows } = await pool.query(
      `UPDATE public.palata_users
       SET full_name = $1, phone = $2, updated_at = now()
       WHERE id = $3
       RETURNING id, email, full_name, phone, role, is_active`,
      [full_name ?? null, phone ?? null, targetUserId],
    );
    if (rows.length === 0) return res.status(404).json({ success: false, error: "USER_NOT_FOUND" });
    console.log("[ADMIN/USERS] updated", { callerId, targetUserId });
    return res.json({ success: true, user: rows[0] });
  } catch (err) {
    console.error("[ADMIN/USERS] error", { stack: err.stack });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

app.put("/api/palata/admin/users/:userId", (req, res) => {
  handleAdminUpdateUser(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[ADMIN/USERS] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

async function requireAdmin(req) {
  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return { ok: false, status: 401, error: "MISSING_TOKEN" };

  const token = authHeader.slice(7);

  let meBody;
  let meStatus;
  try {
    const meRes = await fetchAuthMe(token);
    meStatus = meRes.status;
    const meText = await meRes.text();
    try {
      meBody = JSON.parse(meText);
    } catch {
      meBody = null;
    }
  } catch (err) {
    return { ok: false, status: 502, error: "AUTH_SERVICE_UNREACHABLE" };
  }

  if (meStatus !== 200 || !meBody || meBody.success !== true || !meBody.user?.id) {
    return { ok: false, status: 401, error: "INVALID_TOKEN" };
  }

  if (!pool) {
    return { ok: false, status: 503, error: "DATABASE_NOT_CONFIGURED" };
  }

  const result = await pool.query(
    `SELECT id, role, is_active FROM public.palata_users WHERE id = $1 AND is_active = true LIMIT 1`,
    [meBody.user.id],
  );
  const row = result.rows[0];
  if (!row || row.role !== "admin") {
    return { ok: false, status: 403, error: "FORBIDDEN" };
  }

  return { ok: true, userId: row.id };
}

function toNullable(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === "string" && v.trim() === "") return null;
  return v;
}

function toDateOrNull(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === "string" && v.trim() === "") return null;
  return v;
}

async function handleCertImport(req, res) {
  console.log("[CERT-IMPORT] start");

  let admin;
  try {
    admin = await requireAdmin(req);
  } catch (err) {
    console.error("[CERT-IMPORT] error", { stage: "auth", message: err.message });
    res.status(500).json({ success: false, error: "CERT_IMPORT_FAILED", message: "AUTH_CHECK_FAILED" });
    return;
  }

  if (!admin.ok) {
    res.status(admin.status).json({ success: false, error: admin.error });
    return;
  }

  console.log("[CERT-IMPORT] admin verified", { userId: admin.userId });

  const fileName = typeof req.body?.file_name === "string" ? req.body.file_name.trim() : "";
  const rows = req.body?.rows;
  const batchIndex = Number.isInteger(req.body?.batch_index) ? req.body.batch_index : 0;
  const batchCount = Number.isInteger(req.body?.batch_count) ? req.body.batch_count : 1;

  if (!fileName) {
    res.status(400).json({ success: false, error: "CERT_IMPORT_FAILED", message: "MISSING_FILE_NAME" });
    return;
  }

  if (!Array.isArray(rows)) {
    res.status(400).json({ success: false, error: "CERT_IMPORT_FAILED", message: "ROWS_MUST_BE_ARRAY" });
    return;
  }

  const isFirstBatch = batchIndex === 0;
  const isLastBatch = batchIndex === batchCount - 1;

  console.log("[CERT-IMPORT] rows received", {
    userId: admin.userId,
    fileName,
    count: rows.length,
    batchIndex,
    batchCount,
  });

  if (!pool) {
    res.status(503).json({ success: false, error: "CERT_IMPORT_FAILED", message: "DATABASE_NOT_CONFIGURED" });
    return;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    console.log("[CERT-IMPORT] transaction started");

    if (isFirstBatch) {
      await client.query("TRUNCATE TABLE public.palata_certificates_import");
      console.log("[CERT-IMPORT] staging truncated");
    }

    for (const r of rows) {
      const certificateNumber = toNullable(r.certificate_number);
      const expertFullName = toNullable(r.expert_full_name);
      const validFrom = toDateOrNull(r.valid_from);
      const validTo = toDateOrNull(r.valid_to);
      const certificateStatus = toNullable(r.certificate_status);

      await client.query(
        `INSERT INTO public.palata_certificates_import
           (certificate_number, expert_full_name, specialty_text, certificate_period,
            codes, directions, valid_from, valid_to, certificate_status, load_status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          certificateNumber,
          expertFullName,
          toNullable(r.specialty_text),
          toNullable(r.certificate_period),
          toNullable(r.codes),
          toNullable(r.directions),
          validFrom,
          validTo,
          certificateStatus,
          toNullable(r.load_status),
        ],
      );
    }
    console.log("[CERT-IMPORT] rows inserted", {
      userId: admin.userId,
      count: rows.length,
      batchIndex,
      batchCount,
    });

    if (!isLastBatch) {
      await client.query("COMMIT");
      console.log("[CERT-IMPORT] commit", { userId: admin.userId, fileName, batchIndex, batchCount });
      res.status(200).json({ success: true, batch_ack: true, batch_index: batchIndex });
      return;
    }

    const statsResult = await client.query(
      `SELECT
         count(*)::integer AS total,
         count(*) FILTER (WHERE certificate_status = 'Активный')::integer AS active,
         count(*) FILTER (WHERE certificate_status = 'Истёкший')::integer AS expired,
         count(*) FILTER (WHERE certificate_number IS NULL OR expert_full_name IS NULL)::integer AS parse_errors
       FROM public.palata_certificates_import`,
    );
    const { total, active, expired, parse_errors: parseErrors } = statsResult.rows[0];
    const linkedExpertsCount = 0;
    const unlinkedExpertsCount = total;

    // ── ETL: palata_certificates_import → palata_certificates ─────────────────
    // Перенесено из старой etl_process_certificate_import (v2).
    // Нормализация номера и ФИО, парсинг кодов специальностей из поля codes
    // (или через regex из specialty_text), INSERT/UPDATE по уникальному ключу
    // (certificate_number, specialty_text, certificate_period).
    // Строки без certificate_number пропускаются (фильтр WHERE).
    const etlResult = await client.query(
      `INSERT INTO public.palata_certificates (
         certificate_number, expert_full_name, specialty_text, certificate_period,
         specialty_code, valid_from, valid_to, is_active, source_file_name, source_loaded_at
       )
       SELECT DISTINCT ON (
         trim(COALESCE(certificate_number, '')),
         COALESCE(specialty_text, ''),
         COALESCE(certificate_period, '')
       )
         trim(COALESCE(certificate_number, ''))  AS certificate_number,
         trim(COALESCE(expert_full_name, ''))    AS expert_full_name,
         COALESCE(specialty_text, '')            AS specialty_text,
         COALESCE(certificate_period, '')        AS certificate_period,
         CASE
           WHEN codes IS NOT NULL AND trim(codes) != ''
             THEN regexp_replace(trim(codes), '\\s*,\\s*', ',', 'g')
           WHEN specialty_text IS NOT NULL AND specialty_text ~ '\\d+\\.\\d+'
             THEN array_to_string(
               ARRAY(
                 SELECT DISTINCT m[1]
                 FROM regexp_matches(specialty_text, '(\\d+\\.\\d+)', 'g') AS m
                 ORDER BY m[1]
               ), ','
             )
           ELSE NULL
         END                                     AS specialty_code,
         valid_from,
         valid_to,
         (certificate_status = 'Активный')       AS is_active,
         $1                                      AS source_file_name,
         now()                                   AS source_loaded_at
       FROM public.palata_certificates_import
       WHERE trim(COALESCE(certificate_number, '')) != ''
       ORDER BY
         trim(COALESCE(certificate_number, '')),
         COALESCE(specialty_text, ''),
         COALESCE(certificate_period, ''),
         valid_to DESC NULLS LAST,
         valid_from DESC NULLS LAST,
         ctid DESC
       ON CONFLICT (certificate_number, specialty_text, certificate_period) DO UPDATE SET
         expert_full_name   = EXCLUDED.expert_full_name,
         specialty_code     = EXCLUDED.specialty_code,
         valid_from         = EXCLUDED.valid_from,
         valid_to           = EXCLUDED.valid_to,
         is_active          = EXCLUDED.is_active,
         source_file_name   = EXCLUDED.source_file_name,
         source_loaded_at   = EXCLUDED.source_loaded_at,
         updated_at         = now()`,
      [fileName],
    );
    const certsUpserted = etlResult.rowCount ?? 0;
    console.log("[CERT-IMPORT] etl done", { userId: admin.userId, fileName, certsUpserted });

    const logResult = await client.query(
      `INSERT INTO public.palata_certificate_import_logs
         (created_by, file_name, total_rows, active_count, expired_count,
          parse_error_count, linked_experts_count, unlinked_experts_count, status, error_message)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id, created_at`,
      [
        admin.userId,
        fileName,
        total,
        active,
        expired,
        parseErrors,
        linkedExpertsCount,
        unlinkedExpertsCount,
        "ok",
        null,
      ],
    );
    console.log("[CERT-IMPORT] log inserted", { userId: admin.userId, fileName, logId: logResult.rows[0]?.id });

    await client.query("COMMIT");
    console.log("[CERT-IMPORT] commit", { userId: admin.userId, fileName, batchIndex, batchCount });

    res.status(200).json({
      success: true,
      result: {
        total,
        active,
        expired,
        parse_errors: parseErrors,
        certs_upserted: certsUpserted,
        linked_experts: linkedExpertsCount,
        unlinked_experts: unlinkedExpertsCount,
        file_name: fileName,
        created_at: logResult.rows[0]?.created_at ?? null,
      },
    });
  } catch (err) {
    try {
      await client.query("ROLLBACK");
      console.log("[CERT-IMPORT] rollback", { userId: admin.userId, fileName });
    } catch (rollbackErr) {
      console.error("[CERT-IMPORT] error", { stage: "rollback", message: rollbackErr.message });
    }

    console.error("[CERT-IMPORT] error", {
      message: err.message,
      code: err.code,
      detail: err.detail,
      hint: err.hint,
      table: err.table,
      column: err.column,
      constraint: err.constraint,
    });

    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.post("/api/palata/cert-import", (req, res) => {
  handleCertImport(req, res).catch((err) => {
    const stack = err instanceof Error ? err.stack : String(err);
    console.error("[CERT-IMPORT] error", { stage: "unhandled", stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

async function handleCertImportStats(req, res) {
  let admin;
  try {
    admin = await requireAdmin(req);
  } catch (err) {
    console.error("[CERT-IMPORT-STATS] error", { message: err.message });
    res.status(500).json({ success: false, error: "STATS_FAILED", message: "AUTH_CHECK_FAILED" });
    return;
  }

  if (!admin.ok) {
    res.status(admin.status).json({ success: false, error: admin.error });
    return;
  }

  if (!pool) {
    res.status(503).json({ success: false, error: "STATS_FAILED", message: "DATABASE_NOT_CONFIGURED" });
    return;
  }

  try {
    const logResult = await pool.query(
      `SELECT
         created_at,
         file_name,
         total_rows,
         active_count,
         expired_count,
         parse_error_count,
         linked_experts_count,
         unlinked_experts_count,
         status,
         error_message
       FROM public.palata_certificate_import_logs
       ORDER BY created_at DESC
       LIMIT 1`,
    );

    const countResult = await pool.query(
      `SELECT count(*)::integer AS total FROM public.palata_certificates_import`,
    );

    const last = logResult.rows[0] ?? null;

    console.log("[CERT-IMPORT-STATS] success", { userId: admin.userId, hasLog: Boolean(last) });

    res.status(200).json({
      success: true,
      stats: {
        total: countResult.rows[0]?.total ?? 0,
        active: last?.active_count ?? 0,
        expired: last?.expired_count ?? 0,
        parse_errors: last?.parse_error_count ?? 0,
        linked_experts: last?.linked_experts_count ?? 0,
        unlinked_experts: last?.unlinked_experts_count ?? 0,
        last_upload_at: last?.created_at ?? null,
        file_name: last?.file_name ?? null,
        status: last?.status ?? null,
      },
    });
  } catch (err) {
    console.error("[CERT-IMPORT-STATS] error", {
      message: err.message,
      code: err.code,
      detail: err.detail,
      hint: err.hint,
      table: err.table,
      column: err.column,
    });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

app.get("/api/palata/cert-import/stats", (req, res) => {
  handleCertImportStats(req, res).catch((err) => {
    const stack = err instanceof Error ? err.stack : String(err);
    console.error("[CERT-IMPORT-STATS] error", { stage: "unhandled", stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

async function handleCustomerRegisterCheckEmail(req, res) {
  const email = typeof req.body?.email === "string" ? req.body.email.trim() : "";

  if (!email) {
    res.status(400).json({ success: false, error: "MISSING_EMAIL" });
    return;
  }

  if (!pool) {
    res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" });
    return;
  }

  console.log("[CUSTOMER-REGISTER] check email");

  try {
    const result = await pool.query(
      `SELECT id FROM public.palata_users WHERE lower(email) = lower($1) LIMIT 1`,
      [email],
    );

    if (result.rows.length > 0) {
      res.status(200).json({ success: false, error: "EMAIL_ALREADY_EXISTS" });
      return;
    }

    console.log("[CUSTOMER-REGISTER] success", { stage: "check_email" });
    res.status(200).json({ success: true, exists: false });
  } catch (err) {
    console.error("[CUSTOMER-REGISTER] error", { stage: "check_email", message: err.message });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

async function handleCustomerRegisterCreateUser(req, res) {
  const id = typeof req.body?.id === "string" ? req.body.id : "";
  const role = typeof req.body?.role === "string" ? req.body.role : "";
  const fullName = typeof req.body?.full_name === "string" ? req.body.full_name.trim() : "";
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const phone = typeof req.body?.phone === "string" && req.body.phone.trim() ? req.body.phone.trim() : null;
  const isActive = req.body?.is_active !== false;

  if (!id || !role || !fullName || !email) {
    res.status(400).json({ success: false, error: "MISSING_FIELDS" });
    return;
  }

  if (!pool) {
    res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" });
    return;
  }

  console.log("[CUSTOMER-REGISTER] insert user", { id, role });

  try {
    await pool.query(
      `INSERT INTO public.palata_users (id, role, full_name, email, phone, is_active)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, role, fullName, email, phone, isActive],
    );

    console.log("[CUSTOMER-REGISTER] success", { stage: "insert_user", id });
    res.status(200).json({ success: true });
  } catch (err) {
    console.error("[CUSTOMER-REGISTER] error", {
      stage: "insert_user",
      message: err.message,
      code: err.code,
      detail: err.detail,
      constraint: err.constraint,
    });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

function buildCustomerProfileParams(body) {
  return {
    userId:      typeof body?.user_id === "string" ? body.user_id : "",
    companyName: typeof body?.company_name === "string" && body.company_name.trim() ? body.company_name.trim() : null,
    inn:         typeof body?.inn === "string" && body.inn.trim() ? body.inn.trim() : null,
    contactName: typeof body?.contact_name === "string" && body.contact_name.trim() ? body.contact_name.trim() : null,
    notes:       typeof body?.notes === "string" && body.notes.trim() ? body.notes.trim() : null,
    regionId:    typeof body?.region_id === "string" && body.region_id ? body.region_id : null,
  };
}

async function runCustomerProfileUpsert(pool, { userId, companyName, inn, contactName, notes, regionId }) {
  await pool.query(
    `INSERT INTO public.palata_customer_profiles
       (user_id, company_name, inn, contact_name, notes, region_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (user_id) DO UPDATE SET
       company_name = EXCLUDED.company_name,
       inn          = EXCLUDED.inn,
       contact_name = EXCLUDED.contact_name,
       notes        = EXCLUDED.notes,
       region_id    = EXCLUDED.region_id,
       updated_at   = now()`,
    [userId, companyName, inn, contactName, notes, regionId],
  );
}

async function handleCustomerRegisterUpsertProfile(req, res) {
  const params = buildCustomerProfileParams(req.body);

  if (!params.userId) {
    res.status(400).json({ success: false, error: "MISSING_USER_ID" });
    return;
  }

  if (!pool) {
    res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" });
    return;
  }

  console.log("[CUSTOMER-REGISTER] upsert profile", { userId: params.userId });

  try {
    await runCustomerProfileUpsert(pool, params);
    console.log("[CUSTOMER-REGISTER] success", { stage: "upsert_profile", userId: params.userId });
    res.status(200).json({ success: true });
  } catch (err) {
    console.error("[CUSTOMER-REGISTER] error", {
      stage: "upsert_profile",
      message: err.message,
      code: err.code,
      detail: err.detail,
      constraint: err.constraint,
    });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

async function handleCustomerProfileUpsert(req, res) {
  const params = buildCustomerProfileParams(req.body);

  if (!params.userId) {
    res.status(400).json({ success: false, error: "MISSING_USER_ID" });
    return;
  }

  if (!pool) {
    res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" });
    return;
  }

  console.log("[CUSTOMER-PROFILE] upsert", { userId: params.userId });

  try {
    await runCustomerProfileUpsert(pool, params);
    console.log("[CUSTOMER-PROFILE] success", { stage: "upsert", userId: params.userId });
    res.status(200).json({ success: true });
  } catch (err) {
    console.error("[CUSTOMER-PROFILE] error", {
      stage: "upsert",
      message: err.message,
      code: err.code,
      detail: err.detail,
      constraint: err.constraint,
    });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

async function handleCustomerProfileGet(req, res) {
  const userId = typeof req.params?.userId === "string" ? req.params.userId : "";

  if (!userId) {
    res.status(400).json({ success: false, error: "MISSING_USER_ID" });
    return;
  }

  if (!pool) {
    res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" });
    return;
  }

  console.log("[CUSTOMER-PROFILE] get", { userId });

  try {
    const result = await pool.query(
      `SELECT cp.user_id, cp.company_name, cp.contact_name, cp.notes,
              cp.region_id, cp.created_at, cp.updated_at,
              r.name AS region_name
       FROM public.palata_customer_profiles cp
       LEFT JOIN public.palata_regions r ON r.id = cp.region_id
       WHERE cp.user_id = $1`,
      [userId],
    );

    if (result.rows.length === 0) {
      console.log("[CUSTOMER-PROFILE] success", { stage: "get", userId, found: false });
      res.status(200).json({ success: true, profile: null });
      return;
    }

    const row = result.rows[0];
    const profile = {
      user_id:         row.user_id,
      company_name:    row.company_name ?? null,
      contact_name:    row.contact_name ?? null,
      notes:           row.notes ?? null,
      region_id:       row.region_id ?? null,
      created_at:      row.created_at ?? null,
      updated_at:      row.updated_at ?? null,
      palata_regions:  row.region_name ? { name: row.region_name } : null,
    };

    console.log("[CUSTOMER-PROFILE] success", { stage: "get", userId, found: true });
    res.status(200).json({ success: true, profile });
  } catch (err) {
    console.error("[CUSTOMER-PROFILE] error", { stage: "get", message: err.message });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

async function handleCustomerProfileList(req, res) {
  if (!pool) {
    res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" });
    return;
  }

  console.log("[CUSTOMER-PROFILE] list");

  try {
    const result = await pool.query(
      `SELECT user_id FROM public.palata_customer_profiles`,
    );

    console.log("[CUSTOMER-PROFILE] success", { stage: "list", count: result.rows.length });
    res.status(200).json({ success: true, rows: result.rows });
  } catch (err) {
    console.error("[CUSTOMER-PROFILE] error", { stage: "list", message: err.message });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

async function handleCustomerRegisterGetRole(req, res) {
  const id = typeof req.params?.id === "string" ? req.params.id : "";

  if (!id) {
    res.status(400).json({ success: false, error: "MISSING_ID" });
    return;
  }

  if (!pool) {
    res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" });
    return;
  }

  try {
    const result = await pool.query(
      `SELECT role FROM public.palata_users WHERE id = $1`,
      [id],
    );

    console.log("[CUSTOMER-REGISTER] success", { stage: "get_role", id });
    res.status(200).json({ success: true, role: result.rows[0]?.role ?? null });
  } catch (err) {
    console.error("[CUSTOMER-REGISTER] error", { stage: "get_role", message: err.message });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

app.post("/api/palata/customer-register/check-email", (req, res) => {
  handleCustomerRegisterCheckEmail(req, res).catch((err) => {
    console.error("[CUSTOMER-REGISTER] error", { stage: "unhandled_check_email", stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

app.post("/api/palata/customer-register/create-user", (req, res) => {
  handleCustomerRegisterCreateUser(req, res).catch((err) => {
    console.error("[CUSTOMER-REGISTER] error", { stage: "unhandled_insert_user", stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

app.post("/api/palata/customer-register/upsert-profile", (req, res) => {
  handleCustomerRegisterUpsertProfile(req, res).catch((err) => {
    console.error("[CUSTOMER-REGISTER] error", { stage: "unhandled_upsert_profile", stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

app.get("/api/palata/customer-register/role/:id", (req, res) => {
  handleCustomerRegisterGetRole(req, res).catch((err) => {
    console.error("[CUSTOMER-REGISTER] error", { stage: "unhandled_get_role", stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ─── Expert Registration (no-auth write endpoints) ────────────────────────────
// Called during registration flow before the user has a session token.
// Validates user_id exists in palata_users before writing.

async function expertRegisterValidateUser(userId, pool) {
  const check = await pool.query(
    `SELECT id FROM public.palata_users WHERE id = $1 LIMIT 1`, [userId]
  );
  return check.rows.length > 0;
}

app.post("/api/palata/expert-register/save-regions", (req, res) => {
  (async () => {
    const body = req.body ?? {};
    const userId = typeof body.user_id === "string" ? body.user_id.trim() : "";
    if (!userId) { res.status(400).json({ success: false, error: "MISSING_USER_ID" }); return; }
    if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }
    if (!await expertRegisterValidateUser(userId, pool)) {
      res.status(400).json({ success: false, error: "USER_NOT_FOUND" }); return;
    }
    const rawIds = Array.isArray(body.region_ids) ? body.region_ids.filter(id => typeof id === "string") : [];
    const regionIds = [...new Set(rawIds)];
    console.log("[EXPERT-REGISTER] save-regions", { userId, count: regionIds.length });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`DELETE FROM public.palata_expert_regions WHERE expert_id = $1`, [userId]);
      if (regionIds.length > 0) {
        const placeholders = regionIds.map((_, i) => `($1, $${i + 2})`).join(", ");
        await client.query(
          `INSERT INTO public.palata_expert_regions (expert_id, region_id) VALUES ${placeholders}`,
          [userId, ...regionIds],
        );
      }
      await client.query("COMMIT");
      console.log("[EXPERT-REGISTER] save-regions success", { userId, count: regionIds.length });
      res.status(200).json({ success: true });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("[EXPERT-REGISTER] save-regions error", { userId, message: err.message });
      res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
    } finally {
      client.release();
    }
  })().catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EXPERT-REGISTER] save-regions unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

app.post("/api/palata/expert-register/save-directions", (req, res) => {
  (async () => {
    const body = req.body ?? {};
    const userId = typeof body.user_id === "string" ? body.user_id.trim() : "";
    if (!userId) { res.status(400).json({ success: false, error: "MISSING_USER_ID" }); return; }
    if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }
    if (!await expertRegisterValidateUser(userId, pool)) {
      res.status(400).json({ success: false, error: "USER_NOT_FOUND" }); return;
    }
    const rawIds = Array.isArray(body.direction_ids) ? body.direction_ids.filter(id => typeof id === "string") : [];
    const directionIds = [...new Set(rawIds)];
    console.log("[EXPERT-REGISTER] save-directions", { userId, count: directionIds.length });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`DELETE FROM public.palata_expert_directions WHERE expert_id = $1`, [userId]);
      if (directionIds.length > 0) {
        const placeholders = directionIds.map((_, i) => `($1, $${i + 2})`).join(", ");
        await client.query(
          `INSERT INTO public.palata_expert_directions (expert_id, expertise_direction_id) VALUES ${placeholders}`,
          [userId, ...directionIds],
        );
      }
      await client.query("COMMIT");
      console.log("[EXPERT-REGISTER] save-directions success", { userId, count: directionIds.length });
      res.status(200).json({ success: true });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("[EXPERT-REGISTER] save-directions error", { userId, message: err.message });
      res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
    } finally {
      client.release();
    }
  })().catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EXPERT-REGISTER] save-directions unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

app.post("/api/palata/expert-register/save-certificates", (req, res) => {
  (async () => {
    const body = req.body ?? {};
    const userId = typeof body.user_id === "string" ? body.user_id.trim() : "";
    if (!userId) { res.status(400).json({ success: false, error: "MISSING_USER_ID" }); return; }
    if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }
    if (!await expertRegisterValidateUser(userId, pool)) {
      res.status(400).json({ success: false, error: "USER_NOT_FOUND" }); return;
    }
    const rawCerts = Array.isArray(body.certs) ? body.certs.filter(c => c && typeof c === "object") : [];
    console.log("[EXPERT-REGISTER] save-certificates", { userId, count: rawCerts.length });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`DELETE FROM public.palata_expert_certificates WHERE expert_id = $1`, [userId]);
      for (const cert of rawCerts) {
        const dirIds = Array.isArray(cert.cert_direction_ids)
          ? cert.cert_direction_ids.filter(id => typeof id === "string")
          : [];
        await client.query(
          `INSERT INTO public.palata_expert_certificates
             (expert_id, certificate_number, status, cert_valid_to, cert_expert_name, cert_direction_ids)
           VALUES ($1, $2, $3, $4, $5, $6::uuid[])`,
          [
            userId,
            typeof cert.certificate_number === "string" ? cert.certificate_number : null,
            typeof cert.status === "string" ? cert.status : "verified",
            cert.cert_valid_to ?? null,
            typeof cert.cert_expert_name === "string" ? cert.cert_expert_name : null,
            dirIds,
          ],
        );
      }
      await client.query("COMMIT");
      console.log("[EXPERT-REGISTER] save-certificates success", { userId, count: rawCerts.length });
      res.status(200).json({ success: true });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("[EXPERT-REGISTER] save-certificates error", { userId, message: err.message });
      res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
    } finally {
      client.release();
    }
  })().catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EXPERT-REGISTER] save-certificates unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

app.get("/api/palata/customer-profile", (req, res) => {
  handleCustomerProfileList(req, res).catch((err) => {
    console.error("[CUSTOMER-PROFILE] error", { stage: "unhandled_list", stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

app.get("/api/palata/customer-profile/:userId", (req, res) => {
  handleCustomerProfileGet(req, res).catch((err) => {
    console.error("[CUSTOMER-PROFILE] error", { stage: "unhandled_get", stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

app.post("/api/palata/customer-profile", (req, res) => {
  handleCustomerProfileUpsert(req, res).catch((err) => {
    console.error("[CUSTOMER-PROFILE] error", { stage: "unhandled_upsert", stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ─── Expert Profile ───────────────────────────────────────────────────────────

async function handleExpertProfileGet(req, res) {
  const userId = typeof req.params?.userId === "string" ? req.params.userId.trim() : "";
  if (!userId) { res.status(400).json({ success: false, error: "MISSING_USER_ID" }); return; }
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }
  console.log("[EXPERT-PROFILE] get", { userId });
  try {
    const result = await pool.query(
      `SELECT id, user_id, status, experience_years, education, certifications,
              accepts_requests, business_trip_ready,
              palata_registry_verified, palata_registry_number,
              centrsudexpert_verified, centrsudexpert_registry_number,
              avg_customer_rating, completed_orders_count, decline_rate,
              bio, created_at, updated_at
       FROM public.palata_expert_profiles
       WHERE user_id = $1
       LIMIT 1`,
      [userId],
    );
    const profile = result.rows[0] ?? null;
    console.log("[EXPERT-PROFILE] success", { stage: "get", userId, found: Boolean(profile) });
    console.log("[EXPERT-PROFILE-LOAD] profile found", { userId, found: Boolean(profile) });
    res.status(200).json({ success: true, profile });
  } catch (err) {
    console.error("[EXPERT-PROFILE] error", { stage: "get", message: err.message });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

async function handleExpertProfileList(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }
  const userIdsRaw = typeof req.query?.user_ids === "string" ? req.query.user_ids.trim() : "";
  const userIds = userIdsRaw ? userIdsRaw.split(",").map(s => s.trim()).filter(Boolean) : null;
  const acceptsRequests = req.query?.accepts_requests === "true" ? true : null;
  console.log("[EXPERT-PROFILE] list", { userIdsCount: userIds?.length ?? "all", acceptsRequests });
  try {
    let sql = `SELECT id, user_id, status, experience_years, education, certifications,
                      accepts_requests, business_trip_ready,
                      palata_registry_verified, palata_registry_number,
                      centrsudexpert_verified, centrsudexpert_registry_number,
                      avg_customer_rating, completed_orders_count, decline_rate,
                      bio, created_at, updated_at
               FROM public.palata_expert_profiles`;
    const params = [];
    const conditions = [];
    if (userIds && userIds.length > 0) {
      params.push(userIds);
      conditions.push(`user_id = ANY($${params.length})`);
    }
    if (acceptsRequests === true) {
      conditions.push("accepts_requests = true");
    }
    if (conditions.length > 0) sql += " WHERE " + conditions.join(" AND ");
    const result = await pool.query(sql, params);
    console.log("[EXPERT-PROFILE] success", { stage: "list", count: result.rows.length });
    res.status(200).json({ success: true, rows: result.rows });
  } catch (err) {
    console.error("[EXPERT-PROFILE] error", { stage: "list", message: err.message });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

async function handleExpertProfileUpsert(req, res) {
  const body = req.body ?? {};
  const userId = typeof body.user_id === "string" ? body.user_id.trim() : "";
  if (!userId) { res.status(400).json({ success: false, error: "MISSING_USER_ID" }); return; }
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }
  const bio             = typeof body.bio === "string" ? body.bio : null;
  const expYears        = body.experience_years != null ? (parseInt(body.experience_years) || null) : null;
  const education       = typeof body.education === "string" ? body.education : null;
  const tripReady       = typeof body.business_trip_ready === "boolean" ? body.business_trip_ready : false;
  const accepts         = typeof body.accepts_requests === "boolean" ? body.accepts_requests : true;
  const palataOk        = typeof body.palata_registry_verified === "boolean" ? body.palata_registry_verified : false;
  const palataNum       = typeof body.palata_registry_number === "string" ? body.palata_registry_number : null;
  const centrsudOk      = typeof body.centrsudexpert_verified === "boolean" ? body.centrsudexpert_verified : false;
  const centrsudNum     = typeof body.centrsudexpert_registry_number === "string" ? body.centrsudexpert_registry_number : null;
  const completedOrders = body.completed_orders_count != null ? (parseInt(body.completed_orders_count) || 0) : 0;
  console.log("[EXPERT-PROFILE] upsert", { userId });
  try {
    await pool.query(
      `INSERT INTO public.palata_expert_profiles (
         user_id, bio, experience_years, education,
         business_trip_ready, accepts_requests,
         palata_registry_verified, palata_registry_number,
         centrsudexpert_verified, centrsudexpert_registry_number,
         completed_orders_count
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (user_id) DO UPDATE SET
         bio                             = EXCLUDED.bio,
         experience_years                = EXCLUDED.experience_years,
         education                       = EXCLUDED.education,
         business_trip_ready             = EXCLUDED.business_trip_ready,
         accepts_requests                = EXCLUDED.accepts_requests,
         palata_registry_verified        = EXCLUDED.palata_registry_verified,
         palata_registry_number          = EXCLUDED.palata_registry_number,
         centrsudexpert_verified         = EXCLUDED.centrsudexpert_verified,
         centrsudexpert_registry_number  = EXCLUDED.centrsudexpert_registry_number,
         completed_orders_count          = EXCLUDED.completed_orders_count,
         updated_at                      = now()`,
      [userId, bio, expYears, education, tripReady, accepts,
       palataOk, palataNum, centrsudOk, centrsudNum, completedOrders],
    );
    console.log("[EXPERT-PROFILE] success", { stage: "upsert", userId });
    res.status(200).json({ success: true });
  } catch (err) {
    console.error("[EXPERT-PROFILE] error", { stage: "upsert", message: err.message, code: err.code, constraint: err.constraint });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

app.get("/api/palata/expert-profile", (req, res) => {
  handleExpertProfileList(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EXPERT-PROFILE] error", { stage: "unhandled_list", stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

app.get("/api/palata/expert-profile/:userId", (req, res) => {
  handleExpertProfileGet(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EXPERT-PROFILE] error", { stage: "unhandled_get", stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

app.post("/api/palata/expert-profile", (req, res) => {
  handleExpertProfileUpsert(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EXPERT-PROFILE] error", { stage: "unhandled_upsert", stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ─── Expert Regions ───────────────────────────────────────────────────────────

async function handleExpertRegionsList(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }
  const expertIdsRaw = typeof req.query?.expert_ids === "string" ? req.query.expert_ids.trim() : "";
  const expertIds = expertIdsRaw ? expertIdsRaw.split(",").map(s => s.trim()).filter(Boolean) : null;
  console.log("[EXPERT-REGIONS] list", { expertIdsCount: expertIds?.length ?? "all" });
  try {
    let sql = `SELECT er.expert_id, er.region_id, r.name AS region_name
               FROM public.palata_expert_regions er
               LEFT JOIN public.palata_regions r ON r.id = er.region_id`;
    const params = [];
    if (expertIds && expertIds.length > 0) {
      params.push(expertIds);
      sql += ` WHERE er.expert_id = ANY($1)`;
    }
    const result = await pool.query(sql, params);
    console.log("[EXPERT-REGIONS] success", { stage: "list", count: result.rows.length });
    res.status(200).json({ success: true, rows: result.rows });
  } catch (err) {
    console.error("[EXPERT-REGIONS] error", { stage: "list", message: err.message });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

async function handleExpertRegionsGet(req, res) {
  const expertId = typeof req.params?.expertId === "string" ? req.params.expertId.trim() : "";
  if (!expertId) { res.status(400).json({ success: false, error: "MISSING_EXPERT_ID" }); return; }
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }
  console.log("[EXPERT-REGIONS] get", { expertId });
  try {
    const result = await pool.query(
      `SELECT er.region_id, r.name AS region_name
       FROM public.palata_expert_regions er
       LEFT JOIN public.palata_regions r ON r.id = er.region_id
       WHERE er.expert_id = $1`,
      [expertId],
    );
    console.log("[EXPERT-REGIONS] success", { stage: "get", expertId, count: result.rows.length });
    console.log("[EXPERT-PROFILE-LOAD] regions count", { expertId, count: result.rows.length });
    res.status(200).json({ success: true, rows: result.rows });
  } catch (err) {
    console.error("[EXPERT-REGIONS] error", { stage: "get", message: err.message });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

async function handleExpertRegionsReplace(req, res) {
  // 1. Bearer token required
  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) {
    res.status(401).json({ success: false, error: "MISSING_TOKEN" });
    return;
  }
  const token = authHeader.slice(7);

  // 2. Resolve expert_id from token via /api/auth/me
  let meBody;
  let meStatus;
  try {
    const meRes = await fetchAuthMe(token);
    meStatus = meRes.status;
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
  } catch (err) {
    console.error("[EXPERT-REGIONS] auth /me request failed", { error: String(err) });
    res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
    return;
  }
  if (meStatus !== 200 || !meBody || meBody.success !== true || !meBody.user?.id) {
    res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    return;
  }
  const expertId = meBody.user.id;

  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }

  // 3. Deduplicate region_ids via Set
  const body = req.body ?? {};
  const rawIds = Array.isArray(body.region_ids)
    ? body.region_ids.filter(id => typeof id === "string")
    : [];
  const regionIds = [...new Set(rawIds)];

  console.log("[EXPERT-REGIONS] replace", { expertId, count: regionIds.length });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `DELETE FROM public.palata_expert_regions WHERE expert_id = $1`,
      [expertId],
    );
    if (regionIds.length > 0) {
      const placeholders = regionIds.map((_, i) => `($1, $${i + 2})`).join(", ");
      await client.query(
        `INSERT INTO public.palata_expert_regions (expert_id, region_id) VALUES ${placeholders}`,
        [expertId, ...regionIds],
      );
    }
    await client.query("COMMIT");
    console.log("[EXPERT-REGIONS] success", { stage: "replace", expertId, count: regionIds.length });
    res.status(200).json({ success: true });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("[EXPERT-REGIONS] error", { stage: "replace", message: err.message, code: err.code });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.get("/api/palata/expert-regions", (req, res) => {
  handleExpertRegionsList(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EXPERT-REGIONS] error", { stage: "unhandled_list", stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

app.get("/api/palata/expert-regions/:expertId", (req, res) => {
  handleExpertRegionsGet(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EXPERT-REGIONS] error", { stage: "unhandled_get", stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

app.post("/api/palata/expert-regions", (req, res) => {
  handleExpertRegionsReplace(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EXPERT-REGIONS] error", { stage: "unhandled_replace", stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ─── Expert Directions ────────────────────────────────────────────────────────

async function handleExpertDirectionsList(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }
  const expertIdsRaw = typeof req.query?.expert_ids === "string" ? req.query.expert_ids.trim() : "";
  const expertIds = expertIdsRaw ? expertIdsRaw.split(",").map(s => s.trim()).filter(Boolean) : null;
  console.log("[EXPERT-DIRECTIONS] list", { expertIdsCount: expertIds?.length ?? "all" });
  try {
    let sql = `SELECT ed.expert_id, ed.expertise_direction_id, d.name AS direction_name
               FROM public.palata_expert_directions ed
               LEFT JOIN public.palata_expertise_directions d ON d.id = ed.expertise_direction_id`;
    const params = [];
    if (expertIds && expertIds.length > 0) {
      params.push(expertIds);
      sql += ` WHERE ed.expert_id = ANY($1)`;
    }
    const result = await pool.query(sql, params);
    console.log("[EXPERT-DIRECTIONS] success", { stage: "list", count: result.rows.length });
    res.status(200).json({ success: true, rows: result.rows });
  } catch (err) {
    console.error("[EXPERT-DIRECTIONS] error", { stage: "list", message: err.message });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

async function handleExpertDirectionsGet(req, res) {
  const expertId = typeof req.params?.expertId === "string" ? req.params.expertId.trim() : "";
  if (!expertId) { res.status(400).json({ success: false, error: "MISSING_EXPERT_ID" }); return; }
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }
  console.log("[EXPERT-DIRECTIONS] get", { expertId });
  try {
    const result = await pool.query(
      `SELECT ed.expertise_direction_id, d.name AS direction_name
       FROM public.palata_expert_directions ed
       LEFT JOIN public.palata_expertise_directions d ON d.id = ed.expertise_direction_id
       WHERE ed.expert_id = $1`,
      [expertId],
    );
    console.log("[EXPERT-DIRECTIONS] success", { stage: "get", expertId, count: result.rows.length });
    console.log("[EXPERT-PROFILE-LOAD] directions count", { expertId, count: result.rows.length });
    res.status(200).json({ success: true, rows: result.rows });
  } catch (err) {
    console.error("[EXPERT-DIRECTIONS] error", { stage: "get", message: err.message });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

async function handleExpertDirectionsReplace(req, res) {
  // 1. Bearer token required
  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) {
    res.status(401).json({ success: false, error: "MISSING_TOKEN" });
    return;
  }
  const token = authHeader.slice(7);

  // 2. Resolve expert_id from token via /api/auth/me
  let meBody;
  let meStatus;
  try {
    const meRes = await fetchAuthMe(token);
    meStatus = meRes.status;
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
  } catch (err) {
    console.error("[EXPERT-DIRECTIONS] auth /me request failed", { error: String(err) });
    res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
    return;
  }
  if (meStatus !== 200 || !meBody || meBody.success !== true || !meBody.user?.id) {
    res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    return;
  }
  const expertId = meBody.user.id;

  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }

  // 3. Deduplicate direction_ids via Set
  const body = req.body ?? {};
  const rawIds = Array.isArray(body.direction_ids)
    ? body.direction_ids.filter(id => typeof id === "string")
    : [];
  const directionIds = [...new Set(rawIds)];

  console.log("[EXPERT-DIRECTIONS] replace", { expertId, count: directionIds.length });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `DELETE FROM public.palata_expert_directions WHERE expert_id = $1`,
      [expertId],
    );
    if (directionIds.length > 0) {
      const placeholders = directionIds.map((_, i) => `($1, $${i + 2})`).join(", ");
      await client.query(
        `INSERT INTO public.palata_expert_directions (expert_id, expertise_direction_id) VALUES ${placeholders}`,
        [expertId, ...directionIds],
      );
    }
    await client.query("COMMIT");
    console.log("[EXPERT-DIRECTIONS] success", { stage: "replace", expertId, count: directionIds.length });
    res.status(200).json({ success: true });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("[EXPERT-DIRECTIONS] error", { stage: "replace", message: err.message, code: err.code });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.get("/api/palata/expert-directions", (req, res) => {
  handleExpertDirectionsList(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EXPERT-DIRECTIONS] error", { stage: "unhandled_list", stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

app.get("/api/palata/expert-directions/:expertId", (req, res) => {
  handleExpertDirectionsGet(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EXPERT-DIRECTIONS] error", { stage: "unhandled_get", stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

app.post("/api/palata/expert-directions", (req, res) => {
  handleExpertDirectionsReplace(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EXPERT-DIRECTIONS] error", { stage: "unhandled_replace", stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ─── Expert Certificates ──────────────────────────────────────────────────────

async function handleExpertCertificateList(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }
  const expertIdsRaw = typeof req.query?.expert_ids === "string" ? req.query.expert_ids.trim() : "";
  const expertIds = expertIdsRaw ? expertIdsRaw.split(",").map(s => s.trim()).filter(Boolean) : null;
  const status = typeof req.query?.status === "string" ? req.query.status.trim() : null;
  const directionId = typeof req.query?.direction_id === "string" ? req.query.direction_id.trim() : null;
  const validFrom = typeof req.query?.valid_from === "string" ? req.query.valid_from.trim() : null;
  const validTo = typeof req.query?.valid_to === "string" ? req.query.valid_to.trim() : null;
  const limitRaw = typeof req.query?.limit === "string" ? parseInt(req.query.limit, 10) : null;
  const limit = limitRaw && limitRaw > 0 ? limitRaw : null;
  console.log("[EXPERT-CERT] list", { expertIdsCount: expertIds?.length ?? "all", status, directionId, validFrom, validTo, limit });
  const params = [];
  const conditions = [];
  if (expertIds && expertIds.length > 0) {
    params.push(expertIds);
    conditions.push(`ec.expert_id = ANY($${params.length})`);
  }
  if (status) {
    params.push(status);
    conditions.push(`ec.status = $${params.length}`);
  }
  if (directionId) {
    params.push(directionId);
    conditions.push(`ec.cert_direction_ids @> ARRAY[$${params.length}::uuid]`);
  }
  if (validFrom) {
    params.push(validFrom);
    conditions.push(`ec.cert_valid_to >= $${params.length}`);
  }
  if (validTo) {
    params.push(validTo);
    conditions.push(`ec.cert_valid_to <= $${params.length}`);
  }
  let sql = `SELECT ec.id, ec.expert_id, ec.certificate_number, ec.status, ec.cert_valid_to,
                    ec.cert_expert_name, ec.cert_direction_ids, ec.created_at, ec.updated_at
             FROM public.palata_expert_certificates ec`;
  if (conditions.length > 0) sql += ` WHERE ${conditions.join(" AND ")}`;
  sql += ` ORDER BY ec.cert_valid_to ASC`;
  if (limit) {
    params.push(limit);
    sql += ` LIMIT $${params.length}`;
  }
  try {
    const result = await pool.query(sql, params);
    console.log("[EXPERT-CERT] success", { stage: "list", count: result.rows.length });
    res.status(200).json({ success: true, rows: result.rows });
  } catch (err) {
    console.error("[EXPERT-CERT] error", { stage: "list", message: err.message });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

async function handleExpertCertificateGet(req, res) {
  const expertId = typeof req.params?.expertId === "string" ? req.params.expertId.trim() : "";
  if (!expertId) { res.status(400).json({ success: false, error: "MISSING_EXPERT_ID" }); return; }
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }
  console.log("[EXPERT-CERT] get", { expertId });
  try {
    const result = await pool.query(
      `SELECT ec.id, ec.expert_id, ec.certificate_number, ec.status, ec.cert_valid_to,
              ec.cert_expert_name, ec.cert_direction_ids, ec.created_at, ec.updated_at
       FROM public.palata_expert_certificates ec
       WHERE ec.expert_id = $1
       ORDER BY ec.cert_valid_to ASC`,
      [expertId],
    );
    console.log("[EXPERT-CERT] success", { stage: "get", expertId, count: result.rows.length });
    console.log("[EXPERT-PROFILE-LOAD] certificates count", { expertId, count: result.rows.length });
    res.status(200).json({ success: true, rows: result.rows });
  } catch (err) {
    console.error("[EXPERT-CERT] error", { stage: "get", message: err.message });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

async function handleExpertCertificateReplace(req, res) {
  // 1. Bearer token required
  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) {
    res.status(401).json({ success: false, error: "MISSING_TOKEN" });
    return;
  }
  const token = authHeader.slice(7);

  // 2. Resolve expert_id from token via /api/auth/me
  let meBody;
  let meStatus;
  try {
    const meRes = await fetchAuthMe(token);
    meStatus = meRes.status;
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
  } catch (err) {
    console.error("[EXPERT-CERT] auth /me request failed", { error: String(err) });
    res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
    return;
  }
  if (meStatus !== 200 || !meBody || meBody.success !== true || !meBody.user?.id) {
    res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    return;
  }
  const expertId = meBody.user.id;

  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }

  // 3. Parse certs from body (expert_id from token only, never from body)
  const body = req.body ?? {};
  const rawCerts = Array.isArray(body.certs) ? body.certs : [];
  const certs = rawCerts.filter(c => c && typeof c === "object");

  console.log("[EXPERT-CERT] replace", { expertId, count: certs.length });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `DELETE FROM public.palata_expert_certificates WHERE expert_id = $1`,
      [expertId],
    );
    for (const cert of certs) {
      const dirIds = Array.isArray(cert.cert_direction_ids)
        ? cert.cert_direction_ids.filter(id => typeof id === "string")
        : [];
      await client.query(
        `INSERT INTO public.palata_expert_certificates
           (expert_id, certificate_number, status, cert_valid_to, cert_expert_name, cert_direction_ids)
         VALUES ($1, $2, $3, $4, $5, $6::uuid[])`,
        [
          expertId,
          typeof cert.certificate_number === "string" ? cert.certificate_number : null,
          typeof cert.status === "string" ? cert.status : "verified",
          cert.cert_valid_to ?? null,
          typeof cert.cert_expert_name === "string" ? cert.cert_expert_name : null,
          dirIds,
        ],
      );
    }
    await client.query("COMMIT");
    console.log("[EXPERT-CERT] success", { stage: "replace", expertId, count: certs.length });
    res.status(200).json({ success: true });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("[EXPERT-CERT] error", { stage: "replace", message: err.message, code: err.code });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.get("/api/palata/expert-certificate", (req, res) => {
  handleExpertCertificateList(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EXPERT-CERT] error", { stage: "unhandled_list", stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

app.get("/api/palata/expert-certificate/:expertId", (req, res) => {
  handleExpertCertificateGet(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EXPERT-CERT] error", { stage: "unhandled_get", stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

app.post("/api/palata/expert-certificate", (req, res) => {
  handleExpertCertificateReplace(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EXPERT-CERT] error", { stage: "unhandled_replace", stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── Rating helpers ─────────────────────────────────────────────────────────────

/** Resolve Bearer token → authenticated palata_users row, or return null. */
async function resolveRatingUser(req, res) {
  const authHeader = req.headers.authorization ?? "";
  if (!authHeader.startsWith("Bearer ")) {
    res.status(401).json({ success: false, error: "Необходима авторизация." });
    return null;
  }
  const token = authHeader.slice(7);
  try {
    const meRes = await fetchAuthMe(token);
    if (meRes.status !== 200) {
      res.status(401).json({ success: false, error: "Необходима авторизация." });
      return null;
    }
    const meBody = await meRes.json().catch(() => null);
    if (!meBody?.user?.id) {
      res.status(401).json({ success: false, error: "Необходима авторизация." });
      return null;
    }
    if (!pool) {
      res.status(503).json({ success: false, error: "Сервис временно недоступен. Мы уже работаем над исправлением." });
      return null;
    }
    const ur = await pool.query(
      "SELECT id, email, role FROM public.palata_users WHERE id = $1 AND is_active = true LIMIT 1",
      [meBody.user.id],
    );
    if (!ur.rows[0]) {
      res.status(401).json({ success: false, error: "Необходима авторизация." });
      return null;
    }
    return ur.rows[0];
  } catch {
    res.status(503).json({ success: false, error: "Сервис временно недоступен. Мы уже работаем над исправлением." });
    return null;
  }
}

/** Validate that score is an integer in [1, 5]. */
function validateScore(score, res) {
  if (typeof score !== "number" || !Number.isInteger(score) || score < 1 || score > 5) {
    res.status(400).json({ success: false, error: "Оценка должна быть от 1 до 5." });
    return false;
  }
  return true;
}

// ── GET /api/palata/customer-ratings — query customer ratings ──
// palata_customer_ratings = expert rates customer.
//
// Access rules:
//   request_id   → ownership check: customer/expert/admin of that request
//   customer_id  → auth user.id === customer_id OR admin
//   expert_id    → auth user.id === expert_id OR admin
//   customer_ids → any authenticated user (aggregate view for expert market)
//   request_ids  → any authenticated user (own-data context)
//   no params    → admin only

async function handleCustomerRatingsQuery(req, res) {
  const authUser = await resolveRatingUser(req, res);
  if (!authUser) return;

  const { request_id, customer_id, customer_ids, expert_id, request_ids } = req.query;
  const uid  = authUser.id;
  const role = authUser.role;
  const isAdmin = role === "admin";

  // ── Access control ──────────────────────────────────────────────────────────
  if (request_id) {
    // Per-request: check caller is customer/expert/admin of this request
    const rr = await pool.query(
      "SELECT customer_id, assigned_expert_id FROM public.palata_requests WHERE id = $1 LIMIT 1",
      [request_id],
    ).catch(() => ({ rows: [] }));
    const reqRow = rr.rows[0];
    if (!reqRow) return res.status(403).json({ success: false, error: "Доступ запрещён." });
    const isOwner = reqRow.customer_id === uid || reqRow.assigned_expert_id === uid;
    if (!isAdmin && !isOwner) {
      // Fallback: expert with any match on this request
      const mr = await pool.query(
        "SELECT 1 FROM public.palata_request_matches WHERE request_id = $1 AND expert_id = $2 LIMIT 1",
        [request_id, uid],
      ).catch(() => ({ rows: [] }));
      if (!mr.rows.length) return res.status(403).json({ success: false, error: "Доступ запрещён." });
    }
  } else if (customer_id) {
    // Own data or admin
    if (!isAdmin && uid !== customer_id) {
      return res.status(403).json({ success: false, error: "Доступ запрещён." });
    }
  } else if (expert_id) {
    // Own data or admin
    if (!isAdmin && uid !== expert_id) {
      return res.status(403).json({ success: false, error: "Доступ запрещён." });
    }
  } else if (customer_ids || request_ids) {
    // Aggregate / own-data context — any authenticated user is fine
    // (expert market view, etc.)
  } else {
    // No filter — admin only
    if (!isAdmin) return res.status(403).json({ success: false, error: "Доступ запрещён." });
  }

  // ── Build query ─────────────────────────────────────────────────────────────
  const conditions = [];
  const params = [];
  let idx = 1;

  if (request_id) { conditions.push(`request_id = $${idx}`); params.push(request_id); idx++; }
  if (customer_id) { conditions.push(`customer_id = $${idx}`); params.push(customer_id); idx++; }
  if (expert_id)  { conditions.push(`expert_id = $${idx}`);  params.push(expert_id);  idx++; }
  if (request_ids) {
    const ids = String(request_ids).split(",").map(s => s.trim()).filter(Boolean);
    if (ids.length > 0) { conditions.push(`request_id = ANY($${idx})`); params.push(ids); idx++; }
  }
  if (customer_ids) {
    const ids = String(customer_ids).split(",").map(s => s.trim()).filter(Boolean);
    if (ids.length > 0) { conditions.push(`customer_id = ANY($${idx})`); params.push(ids); idx++; }
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      `SELECT id, request_id, customer_id, expert_id, score, comment, created_at
       FROM public.palata_customer_ratings ${where}`,
      params,
    );
    res.json({ success: true, rows });
  } catch (err) {
    console.error("[CUSTOMER-RATINGS] query failed", { stack: err.stack });
    res.status(500).json({ success: false, error: "Ошибка загрузки оценок." });
  } finally {
    client.release();
  }
}

app.get("/api/palata/customer-ratings", (req, res) => {
  handleCustomerRatingsQuery(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[CUSTOMER-RATINGS] query unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "HANDLER_FAILED" });
  });
});

// ── POST /api/palata/customer-ratings — expert rates customer ──
// palata_customer_ratings = expert rates customer.
//
// Security:
//   - Caller must be authenticated as expert role.
//   - request_id must belong to a request where caller is the assigned expert
//     OR has a completed match (determined from DB, not from browser body).
//   - customer_id is taken from request.customer_id in DB — not from body.
//   - score must be in [1, 5].
//   - Duplicate rating for same (request, expert) pair is rejected with 409.
//   - Transaction: rating INSERT + status_event INSERT are atomic.

async function handleCustomerRatingsInsert(req, res) {
  // 1. Auth
  const authUser = await resolveRatingUser(req, res);
  if (!authUser) return;

  if (authUser.role !== "expert") {
    return res.status(403).json({ success: false, error: "Доступ запрещён." });
  }
  const uid = authUser.id;

  // 2. Parse + validate score
  const { request_id, score, comment } = req.body ?? {};
  // request_id from body is safe (it's just a filter key, ownership is checked next)
  if (typeof request_id !== "string" || !request_id) {
    return res.status(400).json({ success: false, error: "Недопустимый запрос." });
  }
  if (!validateScore(score, res)) return;

  // 3. Fetch request + ownership check
  if (!pool) return res.status(503).json({ success: false, error: "Сервис временно недоступен. Мы уже работаем над исправлением." });
  let reqRow;
  try {
    const rr = await pool.query(
      "SELECT id, customer_id, assigned_expert_id, status FROM public.palata_requests WHERE id = $1 LIMIT 1",
      [request_id],
    );
    reqRow = rr.rows[0];
  } catch {
    return res.status(503).json({ success: false, error: "Сервис временно недоступен. Мы уже работаем над исправлением." });
  }

  if (!reqRow) return res.status(403).json({ success: false, error: "Доступ запрещён." });

  // Expert must be the assigned expert or have a completed match
  let isEligibleExpert = reqRow.assigned_expert_id === uid;
  if (!isEligibleExpert) {
    try {
      const mr = await pool.query(
        "SELECT 1 FROM public.palata_request_matches WHERE request_id = $1 AND expert_id = $2 AND status = 'completed' LIMIT 1",
        [request_id, uid],
      );
      isEligibleExpert = mr.rows.length > 0;
    } catch {
      return res.status(503).json({ success: false, error: "Сервис временно недоступен. Мы уже работаем над исправлением." });
    }
  }
  if (!isEligibleExpert) return res.status(403).json({ success: false, error: "Доступ запрещён." });

  // 4. Customer determined from DB — not from body
  const customerId = reqRow.customer_id;
  if (!customerId) return res.status(403).json({ success: false, error: "Доступ запрещён." });

  // 5. Duplicate check
  try {
    const dup = await pool.query(
      "SELECT 1 FROM public.palata_customer_ratings WHERE request_id = $1 AND expert_id = $2 LIMIT 1",
      [request_id, uid],
    );
    if (dup.rows.length > 0) {
      return res.status(409).json({ success: false, error: "Оценка по этой заявке уже сохранена." });
    }
  } catch {
    return res.status(503).json({ success: false, error: "Сервис временно недоступен. Мы уже работаем над исправлением." });
  }

  // 6. INSERT in transaction (rating + status_event — atomic, unchanged semantics)
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `INSERT INTO public.palata_customer_ratings
         (request_id, customer_id, expert_id, score, comment)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [request_id, customerId, uid, score, comment ?? null],
    );
    await client.query(
      `INSERT INTO public.palata_status_events
         (entity_type, entity_id, old_status, new_status, actor_id, note)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      ["request", request_id, "completed", "completed", null, `Эксперт оценил заказчика: ${score}/5`],
    );
    await client.query("COMMIT");
    res.json({ success: true, id: rows[0]?.id });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("[CUSTOMER-RATINGS] insert failed", { stack: err.stack });
    res.status(500).json({ success: false, error: "Ошибка сохранения оценки." });
  } finally {
    client.release();
  }
}

app.post("/api/palata/customer-ratings", (req, res) => {
  handleCustomerRatingsInsert(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[CUSTOMER-RATINGS] insert unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "HANDLER_FAILED" });
  });
});

// ── GET /api/palata/expert-ratings — query expert ratings ──
// palata_expert_ratings = customer rates expert.
//
// Access rules:
//   request_id   → ownership check: customer/expert/admin of that request
//   customer_id  → auth user.id === customer_id OR admin
//   request_ids  → any authenticated user (own-data context)
//   no params    → admin only

async function handleExpertRatingsQuery(req, res) {
  const authUser = await resolveRatingUser(req, res);
  if (!authUser) return;

  const { request_id, customer_id, request_ids } = req.query;
  const uid  = authUser.id;
  const role = authUser.role;
  const isAdmin = role === "admin";

  // ── Access control ──────────────────────────────────────────────────────────
  if (request_id) {
    const rr = await pool.query(
      "SELECT customer_id, assigned_expert_id FROM public.palata_requests WHERE id = $1 LIMIT 1",
      [request_id],
    ).catch(() => ({ rows: [] }));
    const reqRow = rr.rows[0];
    if (!reqRow) return res.status(403).json({ success: false, error: "Доступ запрещён." });
    const isOwner = reqRow.customer_id === uid || reqRow.assigned_expert_id === uid;
    if (!isAdmin && !isOwner) {
      const mr = await pool.query(
        "SELECT 1 FROM public.palata_request_matches WHERE request_id = $1 AND expert_id = $2 LIMIT 1",
        [request_id, uid],
      ).catch(() => ({ rows: [] }));
      if (!mr.rows.length) return res.status(403).json({ success: false, error: "Доступ запрещён." });
    }
  } else if (customer_id) {
    if (!isAdmin && uid !== customer_id) {
      return res.status(403).json({ success: false, error: "Доступ запрещён." });
    }
  } else if (request_ids) {
    // Own-data context — any authenticated user
  } else {
    // No filter — admin only
    if (!isAdmin) return res.status(403).json({ success: false, error: "Доступ запрещён." });
  }

  // ── Build query ─────────────────────────────────────────────────────────────
  const conditions = [];
  const params = [];
  let idx = 1;

  if (request_id) { conditions.push(`request_id = $${idx}`); params.push(request_id); idx++; }
  if (customer_id) { conditions.push(`customer_id = $${idx}`); params.push(customer_id); idx++; }
  if (request_ids) {
    const ids = String(request_ids).split(",").map(s => s.trim()).filter(Boolean);
    if (ids.length > 0) { conditions.push(`request_id = ANY($${idx})`); params.push(ids); idx++; }
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      `SELECT id, request_id, expert_id, customer_id, score, comment, created_at
       FROM public.palata_expert_ratings
       ${where}`,
      params,
    );
    res.json({ success: true, rows });
  } catch (err) {
    console.error("[EXPERT-RATINGS] query failed", { stack: err.stack });
    res.status(500).json({ success: false, error: "Ошибка загрузки оценок." });
  } finally {
    client.release();
  }
}

app.get("/api/palata/expert-ratings", (req, res) => {
  handleExpertRatingsQuery(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EXPERT-RATINGS] query unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "HANDLER_FAILED" });
  });
});

// ── POST /api/palata/expert-ratings — customer rates expert ──
// palata_expert_ratings = customer rates expert.
//
// Security:
//   - Caller must be authenticated as customer role.
//   - request_id must belong to a request where caller is the customer
//     (determined from DB, not from browser body).
//   - expert_id is taken from request.assigned_expert_id in DB — not from body.
//   - score must be in [1, 5].
//   - Duplicate rating for same (request, customer) pair is rejected with 409.
//   - Transaction: rating INSERT + status_event INSERT are atomic.

async function handleExpertRatingsInsert(req, res) {
  // 1. Auth
  const authUser = await resolveRatingUser(req, res);
  if (!authUser) return;

  if (authUser.role !== "customer") {
    return res.status(403).json({ success: false, error: "Доступ запрещён." });
  }
  const uid = authUser.id;

  // 2. Parse + validate score
  const { request_id, score, comment } = req.body ?? {};
  if (typeof request_id !== "string" || !request_id) {
    return res.status(400).json({ success: false, error: "Недопустимый запрос." });
  }
  if (!validateScore(score, res)) return;

  // 3. Fetch request + ownership check
  if (!pool) return res.status(503).json({ success: false, error: "Сервис временно недоступен. Мы уже работаем над исправлением." });
  let reqRow;
  try {
    const rr = await pool.query(
      "SELECT id, customer_id, assigned_expert_id FROM public.palata_requests WHERE id = $1 LIMIT 1",
      [request_id],
    );
    reqRow = rr.rows[0];
  } catch {
    return res.status(503).json({ success: false, error: "Сервис временно недоступен. Мы уже работаем над исправлением." });
  }

  // 403 for both missing and unauthorized — don't reveal foreign request existence
  if (!reqRow || reqRow.customer_id !== uid) {
    return res.status(403).json({ success: false, error: "Доступ запрещён." });
  }

  // 4. Expert determined from DB — not from body
  const expertId = reqRow.assigned_expert_id;
  if (!expertId) return res.status(403).json({ success: false, error: "Доступ запрещён." });

  // 5. Duplicate check
  try {
    const dup = await pool.query(
      "SELECT 1 FROM public.palata_expert_ratings WHERE request_id = $1 AND customer_id = $2 LIMIT 1",
      [request_id, uid],
    );
    if (dup.rows.length > 0) {
      return res.status(409).json({ success: false, error: "Оценка по этой заявке уже сохранена." });
    }
  } catch {
    return res.status(503).json({ success: false, error: "Сервис временно недоступен. Мы уже работаем над исправлением." });
  }

  // 6. INSERT in transaction (rating + status_event — atomic, unchanged semantics)
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `INSERT INTO public.palata_expert_ratings
         (request_id, expert_id, customer_id, score, comment)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [request_id, expertId, uid, score, comment ?? null],
    );
    await client.query(
      `INSERT INTO public.palata_status_events
         (entity_type, entity_id, old_status, new_status, actor_id, note)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      ["request", request_id, "completed", "completed", null, `Заказчик оценил эксперта: ${score}/5`],
    );
    await client.query("COMMIT");
    res.json({ success: true, id: rows[0]?.id });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("[EXPERT-RATINGS] insert failed", { stack: err.stack });
    res.status(500).json({ success: false, error: "Ошибка сохранения оценки." });
  } finally {
    client.release();
  }
}

app.post("/api/palata/expert-ratings", (req, res) => {
  handleExpertRatingsInsert(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EXPERT-RATINGS] insert unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "HANDLER_FAILED" });
  });
});

// ── POST /api/palata/email-events — log an email event (no auth required) ──

async function handleEmailEventInsert(req, res) {
  const { recipient_id, email_address, template_name, subject, context, sent_at, error: eventError } = req.body ?? {};
  if (!email_address || !template_name || !sent_at) {
    return res.status(400).json({ success: false, error: "MISSING_REQUIRED_FIELDS" });
  }
  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      `INSERT INTO public.palata_email_events
         (recipient_id, email_address, template_name, subject, context, sent_at, error)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [
        recipient_id ?? null,
        email_address,
        template_name,
        subject ?? null,
        context != null ? JSON.stringify(context) : null,
        sent_at,
        eventError ?? null,
      ],
    );
    res.json({ success: true, id: rows[0]?.id });
  } catch (err) {
    console.error("[EMAIL-EVENTS] insert failed", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.post("/api/palata/email-events", (req, res) => {
  handleEmailEventInsert(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EMAIL-EVENTS] insert unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── GET /api/palata/email-events — two modes: request_id (per-request auth) or admin list ──

async function handleEmailEventsQuery(req, res) {
  const { request_id, template, mode, recipient } = req.query;

  // ── Mode 1: request_id — verify token, check per-request access ─────────────
  if (request_id) {
    const authHeader = req.headers["authorization"] ?? "";
    if (!authHeader.startsWith("Bearer ") || authHeader.slice(7).length === 0) {
      return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
    }
    const token = authHeader.slice(7);

    let meBody;
    let meStatus;
    try {
      const meRes = await fetchAuthMe(token);
      meStatus = meRes.status;
      const meText = await meRes.text();
      try { meBody = JSON.parse(meText); } catch { meBody = null; }
    } catch {
      return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
    }

    if (meStatus !== 200 || !meBody?.success || !meBody?.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }

    const userId = meBody.user.id;
    const role = meBody.user.role;

    const client = await pool.connect();
    try {
      let hasAccess = role === "admin";

      if (!hasAccess) {
        const reqResult = await client.query(
          `SELECT customer_id, assigned_expert_id FROM public.palata_requests WHERE id = $1 LIMIT 1`,
          [request_id],
        );
        if (reqResult.rows.length === 0) {
          return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" });
        }
        const r = reqResult.rows[0];
        if (r.customer_id === userId || r.assigned_expert_id === userId) {
          hasAccess = true;
        } else {
          const matchResult = await client.query(
            `SELECT 1 FROM public.palata_request_matches WHERE request_id = $1 AND expert_id = $2 LIMIT 1`,
            [request_id, userId],
          );
          if (matchResult.rows.length > 0) hasAccess = true;
        }
      }

      if (!hasAccess) {
        return res.status(403).json({ success: false, error: "FORBIDDEN" });
      }

      const { rows } = await client.query(
        `SELECT id, recipient_id, email_address, template_name, subject, context, sent_at, error
         FROM public.palata_email_events
         WHERE context @> $1::jsonb
         ORDER BY sent_at DESC
         LIMIT 50`,
        [JSON.stringify({ request_id })],
      );
      res.json({ success: true, rows, total: null });
    } catch (err) {
      console.error("[EMAIL-EVENTS] request_id query failed", { stack: err.stack });
      res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
    } finally {
      client.release();
    }
    return;
  }

  // ── Mode 2: admin list — requireAdmin, with filters ──────────────────────────
  const admin = await requireAdmin(req);
  if (!admin.ok) {
    return res.status(admin.status).json({ success: false, error: admin.error });
  }

  const conditions = [];
  const params = [];
  let idx = 1;

  if (template) {
    conditions.push(`template_name = $${idx}`);
    params.push(template);
    idx++;
  }
  if (mode === "test") {
    conditions.push(`error = 'TEST_MODE'`);
  } else if (mode === "real") {
    conditions.push(`error IS NULL`);
  }
  if (recipient) {
    conditions.push(`email_address ILIKE $${idx}`);
    params.push(`%${recipient}%`);
    idx++;
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      `SELECT id, recipient_id, email_address, template_name, subject, context,
              sent_at, delivered_at, opened_at, error
       FROM public.palata_email_events
       ${where}
       ORDER BY sent_at DESC
       LIMIT 300`,
      params,
    );
    const cntRes = await client.query(
      `SELECT COUNT(*)::int AS total FROM public.palata_email_events ${where}`,
      params,
    );
    res.json({ success: true, rows, total: cntRes.rows[0]?.total ?? rows.length });
  } catch (err) {
    console.error("[EMAIL-EVENTS] admin-list query failed", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.get("/api/palata/email-events", (req, res) => {
  handleEmailEventsQuery(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EMAIL-EVENTS] query unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── GET /api/palata/specialty-codes — lookup specialty codes by code list ──

async function handleSpecialtyCodesLookup(req, res) {
  const rawCodes = (req.query.codes ?? "").trim();
  if (!rawCodes) {
    return res.json({ success: true, rows: [] });
  }
  const codeList = rawCodes.split(",").map(c => c.trim()).filter(Boolean);
  if (codeList.length === 0) {
    return res.json({ success: true, rows: [] });
  }
  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      `SELECT code, expertise_direction_id
       FROM public.palata_specialty_codes
       WHERE code = ANY($1)`,
      [codeList],
    );
    res.json({ success: true, rows });
  } catch (err) {
    console.error("[SPECIALTY-CODES] query failed", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.get("/api/palata/specialty-codes", (req, res) => {
  handleSpecialtyCodesLookup(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[SPECIALTY-CODES] unhandled error", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── GET /api/palata/certificates — lookup certificates by number fragment ──

async function handleCertificatesLookup(req, res) {
  const certId = (req.query.cert_id ?? "").trim();
  if (!certId) {
    return res.json({ success: true, rows: [] });
  }
  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      `SELECT certificate_number, expert_full_name, specialty_code, valid_to, is_active
       FROM public.palata_certificates
       WHERE certificate_number ILIKE $1`,
      [`%${certId}%`],
    );
    res.json({ success: true, rows });
  } catch (err) {
    console.error("[CERTIFICATES] query failed", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.get("/api/palata/certificates", (req, res) => {
  handleCertificatesLookup(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[CERTIFICATES] unhandled error", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── GET /api/palata/regions — list regions from PostgreSQL ──

async function handleRegionsList(_req, res) {
  const client = await pool.connect();
  try {
    const { rows } = await client.query(`
      SELECT id, name, sort_order
      FROM public.palata_regions
      ORDER BY sort_order ASC NULLS LAST, name ASC
    `);
    res.json({ success: true, rows });
  } catch (err) {
    console.error("[REGIONS] query failed", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.get("/api/palata/regions", (_req, res) => {
  handleRegionsList(_req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[REGIONS] unhandled error", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── GET /api/palata/expertise-directions — list active expertise directions from PostgreSQL ──

async function handleExpertiseDirectionsList(_req, res) {
  const client = await pool.connect();
  try {
    const { rows } = await client.query(`
      SELECT id, name, slug, sort_order, is_active, created_at, updated_at
      FROM public.palata_expertise_directions
      WHERE is_active = true
      ORDER BY sort_order ASC, name ASC
    `);
    res.json({ success: true, rows });
  } catch (err) {
    console.error("[EXPERTISE-DIRECTIONS] query failed", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.get("/api/palata/expertise-directions", (_req, res) => {
  handleExpertiseDirectionsList(_req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EXPERTISE-DIRECTIONS] unhandled error", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── GET /api/palata/requests/:requestId/detail — read request + matches + contacts + events ──

async function handleRequestDetail(req, res) {
  // 1. Bearer token required
  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });

  const token = authHeader.slice(7);

  // 2. Verify token via /api/auth/me
  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[REQUEST-DETAIL] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const authUserId = meBody.user.id;
  const { requestId } = req.params;

  const client = await pool.connect();
  try {
    // 3. Resolve caller role
    const userRow = (await client.query(
      `SELECT id, role FROM public.palata_users WHERE id = $1 AND is_active = true LIMIT 1`,
      [authUserId],
    )).rows[0];
    if (!userRow) return res.status(403).json({ success: false, error: "FORBIDDEN" });

    // 4. Fetch the request
    const requestRow = (await client.query(
      `SELECT * FROM public.palata_requests WHERE id = $1 LIMIT 1`,
      [requestId],
    )).rows[0];
    if (!requestRow) return res.json({ success: false, error: "REQUEST_NOT_FOUND" });

    // 5. Access check (mirrors current page access model)
    const isAdmin = userRow.role === "admin";
    const isOwner = userRow.role === "customer" && requestRow.customer_id === authUserId;
    let isMatchedExpert = false;
    if (userRow.role === "expert") {
      const matchCheck = await client.query(
        `SELECT 1 FROM public.palata_request_matches WHERE request_id = $1 AND expert_id = $2 LIMIT 1`,
        [requestId, authUserId],
      );
      isMatchedExpert = matchCheck.rows.length > 0;
    }
    if (!isAdmin && !isOwner && !isMatchedExpert) {
      return res.status(403).json({ success: false, error: "FORBIDDEN" });
    }

    // 6. Four parallel SELECTs
    const [matchesQ, contactsQ, eventsQ] = await Promise.all([
      client.query(
        `SELECT id, request_id, expert_id, matching_round, status, decline_reason, decline_note,
                can_start_from_date, proposed_at, responded_at, created_at, updated_at
         FROM public.palata_request_matches
         WHERE request_id = $1
         ORDER BY matching_round ASC, proposed_at ASC`,
        [requestId],
      ),
      client.query(
        `SELECT
             id,
             request_id,
             expert_id,
             revealed_at,
             customer_phone,
             customer_email,
             expert_phone,
             expert_email,
             contact_opened_at,
             expert_status,
             expert_status_updated_at,
             failure_reason,
             expert_comment
         FROM public.palata_request_contacts
         WHERE request_id = $1
         ORDER BY revealed_at ASC`,
        [requestId],
      ),
      client.query(
        `SELECT id, entity_type, entity_id, old_status, new_status, actor_id, note, created_at
         FROM public.palata_status_events
         WHERE entity_type = 'request' AND entity_id = $1
         ORDER BY created_at ASC`,
        [requestId],
      ),
    ]);

    res.json({
      success: true,
      request: requestRow,
      matches:  matchesQ.rows,
      contacts: contactsQ.rows,
      events:   eventsQ.rows,
    });
  } catch (err) {
    console.error("[REQUEST-DETAIL] query failed", {
      requestId,
      userId: authUserId ?? null,
      code: err.code,
      message: err.message,
      detail: err.detail,
      hint: err.hint,
    });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.get("/api/palata/requests/:requestId/detail", (req, res) => {
  handleRequestDetail(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[REQUEST-DETAIL] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── POST /api/palata/requests/:requestId/take-work — expert takes request into work ──
async function handleTakeWork(req, res) {
  // 1. Bearer token required
  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);

  // 2. Verify token
  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[TAKE-WORK] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const expertId = meBody.user.id;
  const { requestId } = req.params;
  const { actionItemId = null, canStartFrom = null } = req.body ?? {};

  if (!pool) return res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" });
  let currentStep = "connect";
  const client = await pool.connect();
  try {
    currentStep = "begin";
    await client.query("BEGIN");

    const now = new Date().toISOString();

    // ── 1. Load request with row-level lock (authoritative source) ──────
    currentStep = "load_request";
    const requestRow = (await client.query(
      `SELECT id, status, customer_id, title
       FROM public.palata_requests
       WHERE id = $1
       FOR UPDATE`,
      [requestId],
    )).rows[0];

    if (!requestRow) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" });
    }

    // Guard: block if request is already in a locked / terminal state (status only; match checked below)
    {
      const g = guardTakeWork(requestRow.status, "can_start_from" /* placeholder to pass status check */);
      if (g && g.code === "REQUEST_STATUS_CONFLICT") {
        await client.query("ROLLBACK");
        return res.status(409).json({ success: false, ...g });
      }
    }

    const custId = requestRow.customer_id;
    const requestTitle = requestRow.title;
    const shortId = `#${requestId.slice(0, 8).toUpperCase()}`;
    const orderLabel = requestTitle ? `«${requestTitle}»` : shortId;

    // ── 2. Find this expert's active match (with status) ──────────────────
    currentStep = "find_match";
    const matchRow = (await client.query(
      `SELECT id, status FROM public.palata_request_matches
       WHERE request_id = $1 AND expert_id = $2
       ORDER BY matching_round DESC, proposed_at DESC
       LIMIT 1`,
      [requestId, expertId],
    )).rows[0];

    const matchId = matchRow?.id ?? null;

    // Guard: expert's match must be in an acceptable state to take work
    {
      const g = guardTakeWork(requestRow.status, matchRow?.status ?? null);
      if (g) {
        await client.query("ROLLBACK");
        return res.status(409).json({ success: false, ...g });
      }
    }

    // ── 3. Update expert's match → accepted_work ──────────────────────────
    currentStep = "update_match_accepted_work";
    if (matchId) {
      await client.query(
        `UPDATE public.palata_request_matches
         SET status = 'accepted_work', responded_at = $1
         WHERE id = $2`,
        [now, matchId],
      );
    }

    // ── 4. Find other active matches for this request ─────────────────────
    currentStep = "find_other_matches";
    // (mirrors: .neq("expert_id", userId).not("status","in","(declined,closed_by_other_expert,withdrawn,completed)"))
    const otherMatchRows = (await client.query(
      `SELECT id, expert_id, responded_at, status
       FROM public.palata_request_matches
       WHERE request_id = $1
         AND expert_id != $2
         AND status NOT IN ('declined','closed_by_other_expert','withdrawn','completed')`,
      [requestId, expertId],
    )).rows;

    // Only close experts who were actually involved (responded_at set).
    // Auto-matched experts (responded_at = null) are left untouched.
    const involvedMatches = otherMatchRows.filter(m => m.responded_at !== null);

    // ── 5. Close involved matches ─────────────────────────────────────────
    currentStep = "close_other_matches";
    if (involvedMatches.length > 0) {
      const involvedIds = involvedMatches.map(m => m.id);
      await client.query(
        `UPDATE public.palata_request_matches
         SET status = 'closed_by_other_expert'
         WHERE id = ANY($1::uuid[])`,
        [involvedIds],
      );
    }

    // ── 6. Request → in_work, set assigned_expert_id ────────────────────
    currentStep = "update_request_in_work";
    await client.query(
      `UPDATE public.palata_requests
       SET status = 'in_work', assigned_expert_id = $3, updated_at = $1
       WHERE id = $2`,
      [now, requestId, expertId],
    );

    // ── 7. Contact record → accepted_work ─────────────────────────────────
    currentStep = "update_contact";
    await client.query(
      `UPDATE public.palata_request_contacts
       SET expert_status = 'accepted_work', expert_status_updated_at = $1
       WHERE request_id = $2 AND expert_id = $3`,
      [now, requestId, expertId],
    );

    // ── 8. Resolve this expert's action item (if provided) ───────────────
    if (actionItemId) {
      await client.query(
        `UPDATE public.palata_action_items
         SET is_resolved = true, status = 'resolved', resolved_at = $1
         WHERE id = $2`,
        [now, actionItemId],
      );
    }

    // ── 9. Cancel all other open action items for this request ────────────
    if (actionItemId) {
      await client.query(
        `UPDATE public.palata_action_items
         SET is_resolved = true, status = 'cancelled', resolved_at = $1
         WHERE request_id = $2
           AND is_resolved = false
           AND id != $3`,
        [now, requestId, actionItemId],
      );
    } else {
      await client.query(
        `UPDATE public.palata_action_items
         SET is_resolved = true, status = 'cancelled', resolved_at = $1
         WHERE request_id = $2
           AND is_resolved = false`,
        [now, requestId],
      );
    }

    // ── 10. Notify involved experts: other_expert_took_order ──────────────
    for (const om of involvedMatches) {
      await client.query(
        `INSERT INTO public.palata_action_items
           (request_id, expert_id, customer_id, assigned_to_user_id, assigned_role,
            action_type, title, description, payload, status, is_read, is_resolved)
         VALUES ($1,$2,$3,$4,'expert','other_expert_took_order',
                 'На заказ назначен другой эксперт',$5,$6,'open',false,false)`,
        [
          requestId,
          om.expert_id,
          custId,
          om.expert_id,
          `По заказу ${orderLabel} был выбран другой эксперт.`,
          JSON.stringify({ request_id: requestId }),
        ],
      );
    }

    // ── 11. Action item for customer: expert_started_work ─────────────────
    if (custId) {
      await client.query(
        `INSERT INTO public.palata_action_items
           (request_id, expert_id, customer_id, assigned_to_user_id, assigned_role,
            action_type, title, description, payload, status, is_read, is_resolved)
         VALUES ($1,$2,$3,$3,'customer','expert_started_work',
                 'Эксперт взял заказ в работу',$4,$5,'open',false,false)`,
        [
          requestId,
          expertId,
          custId,
          `Эксперт подтвердил готовность и приступил к заказу ${shortId}`,
          JSON.stringify({ expert_id: expertId, can_start_from: canStartFrom }),
        ],
      );
    }

    // ── 14. Status event (mirrors logStatusEvent) ─────────────────────────
    await client.query(
      `INSERT INTO public.palata_status_events
         (entity_type, entity_id, old_status, new_status, actor_id, note)
       VALUES ('request',$1,'expert_selection','in_work',null,'Эксперт взял заказ в работу')`,
      [requestId],
    );

    // ── Fetch customer email for frontend to use in email notifications ───
    let custEmail = null;
    if (custId) {
      const emailRow = (await client.query(
        `SELECT email FROM public.palata_users WHERE id = $1 LIMIT 1`,
        [custId],
      )).rows[0];
      custEmail = emailRow?.email ?? null;
    }

    await client.query("COMMIT");

    return res.json({ success: true, custId, custEmail });
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("[TAKE-WORK] tx failed", {
      step: currentStep,
      errCode: err.code,
      errDetail: err.detail,
      errConstraint: err.constraint,
      message: err.message,
      stack: err.stack,
    });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.post("/api/palata/requests/:requestId/take-work", (req, res) => {
  handleTakeWork(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[TAKE-WORK] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── POST /api/palata/requests/:requestId/complete — expert completes work ────────
async function handleCompleteWork(req, res) {
  // 1. Bearer token required
  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);

  // 2. Verify token → get expertId
  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[COMPLETE-WORK] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const expertId = meBody.user.id;
  const { requestId } = req.params;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const completedAt = new Date().toISOString();

    // ── 1. Load request with row-level lock ──────────────────────────────
    const requestRow = (await client.query(
      `SELECT id, status, customer_id, title, assigned_expert_id
       FROM public.palata_requests
       WHERE id = $1
       FOR UPDATE`,
      [requestId],
    )).rows[0];

    if (!requestRow) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" });
    }

    const custId    = requestRow.customer_id;
    const oldStatus = requestRow.status;
    const shortReqId = `#${requestId.slice(0, 8).toUpperCase()}`;

    // ── 2. Find expert's active match (with status) ───────────────────────
    const matchRow = (await client.query(
      `SELECT id, status FROM public.palata_request_matches
       WHERE request_id = $1 AND expert_id = $2
       ORDER BY matching_round DESC, proposed_at DESC
       LIMIT 1`,
      [requestId, expertId],
    )).rows[0];

    const matchId = matchRow?.id ?? null;

    // Guard: only complete from in_work; must be the assigned expert with accepted_work match
    {
      const g = guardCompleteWork(
        requestRow.status,
        requestRow.assigned_expert_id,
        expertId,
        matchRow?.status ?? null,
      );
      if (g) {
        await client.query("ROLLBACK");
        return res.status(g.httpStatus ?? 409).json({ success: false, ...g });
      }
    }

    // ── 3. Match → completed ──────────────────────────────────────────────
    if (matchId) {
      await client.query(
        `UPDATE public.palata_request_matches
         SET status = 'completed', responded_at = $1
         WHERE id = $2`,
        [completedAt, matchId],
      );
    }

    // ── 4. Request → completed ────────────────────────────────────────────
    await client.query(
      `UPDATE public.palata_requests
       SET status = 'completed', updated_at = $1
       WHERE id = $2`,
      [completedAt, requestId],
    );

    // ── 5. Contact record → completed ─────────────────────────────────────
    await client.query(
      `UPDATE public.palata_request_contacts
       SET expert_status = 'completed', expert_status_updated_at = $1
       WHERE request_id = $2 AND expert_id = $3`,
      [completedAt, requestId, expertId],
    );

    // ── 6. Status event (mirrors logEvent) ────────────────────────────────
    await client.query(
      `INSERT INTO public.palata_status_events
         (entity_type, entity_id, old_status, new_status, actor_id, note)
       VALUES ('request', $1, $2, 'completed', null, 'Работа завершена экспертом')`,
      [requestId, oldStatus],
    );

    // ── 7. Action item for customer: expert_completed_order ───────────────
    if (custId) {
      await client.query(
        `INSERT INTO public.palata_action_items
           (request_id, expert_id, customer_id, assigned_to_user_id, assigned_role,
            action_type, title, description, payload, status, is_read, is_resolved)
         VALUES ($1,$2,$3,$3,'customer','expert_completed_order',
                 'Эксперт завершил заказ',
                 'Эксперт завершил работу по заказу. Оцените эксперта.',$4,
                 'open',false,false)`,
        [
          requestId,
          expertId,
          custId,
          JSON.stringify({ request_id: requestId, expert_id: expertId, completed_at: completedAt }),
        ],
      );
    }

    await client.query("COMMIT");

    return res.json({ success: true });
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("[COMPLETE-WORK] tx failed", { stack: err.stack });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.post("/api/palata/requests/:requestId/complete", (req, res) => {
  handleCompleteWork(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[COMPLETE-WORK] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── POST /api/palata/requests/:requestId/select-expert ────────────────────────────
//    source="dashboard" → ExpertsMatchedCard in CustomerDashboard
//    source="detail"    → handleSelectExpert in RequestDetail
async function handleSelectExpert(req, res) {
  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);

  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[SELECT-EXPERT] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const customerId = meBody.user.id;
  const { requestId } = req.params;
  const { expertId, matchId, actionItemId = null, source, expertName = null } = req.body ?? {};

  if (!expertId || !matchId || !source) {
    return res.status(400).json({ success: false, error: "MISSING_PARAMS" });
  }

  const client = await pool.connect();
  let currentStep = "start";
  try {
    await client.query("BEGIN");

    const now = new Date().toISOString();

    // ── 1. Load request ───────────────────────────────────────────────────
    currentStep = "load request";
    const requestRow = (await client.query(
      `SELECT id, status, customer_id, title
       FROM public.palata_requests WHERE id = $1 LIMIT 1`,
      [requestId],
    )).rows[0];

    if (!requestRow) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" });
    }
    if (requestRow.customer_id !== customerId) {
      await client.query("ROLLBACK");
      return res.status(403).json({ success: false, error: "NOT_OWNER" });
    }

    // ── Guard: dashboard — request not already closed ─────────────────────
    if (source === "dashboard") {
      const s = requestRow.status;
      if (s === "in_work" || s === "completed" || s === "cancelled") {
        await client.query("ROLLBACK");
        return res.status(409).json({ success: false, error: "REQUEST_ALREADY_CLOSED", freshStatus: s });
      }
    }

    // ── Guard: detail — selected expert has not yet accepted_work ─────────
    if (source === "detail") {
      currentStep = "guard check accepted_work";
      const inWorkRow = (await client.query(
        `SELECT 1
         FROM public.palata_request_contacts
         WHERE request_id = $1
           AND expert_id = $2
           AND expert_status = 'accepted_work'
         LIMIT 1`,
        [requestId, expertId],
      )).rows[0];
      if (inWorkRow) {
        await client.query("ROLLBACK");
        return res.status(409).json({ success: false, error: "EXPERT_ALREADY_TOOK_WORK" });
      }
    }

    const reqTitle   = requestRow.title ?? "";
    const oldStatus  = requestRow.status;
    const shortReqId = `#${requestId.slice(0, 8).toUpperCase()}`;
    const noteName   = expertName ?? expertId.slice(0, 8);

    // ── 2. Load customer contact info ─────────────────────────────────────
    currentStep = "load customer";
    const custRow = (await client.query(
      `SELECT email, phone FROM public.palata_users WHERE id = $1 LIMIT 1`,
      [customerId],
    )).rows[0];
    const custEmail = custRow?.email ?? null;
    const custPhone = custRow?.phone ?? null;

    // ── 3. Load expert email ──────────────────────────────────────────────
    currentStep = "load expert";
    const expertRow = (await client.query(
      `SELECT email FROM public.palata_users WHERE id = $1 LIMIT 1`,
      [expertId],
    )).rows[0];
    const expertEmail = expertRow?.email ?? null;

    // ── 4. Update match status ────────────────────────────────────────────
    currentStep = "update match status";
    await client.query(
      `UPDATE public.palata_request_matches
       SET status = 'selected_by_customer', responded_at = $1
       WHERE id = $2`,
      [now, matchId],
    );

    // ── 5. Update request (dashboard only) ───────────────────────────────
    if (source === "dashboard") {
      currentStep = "update request status";
      await client.query(
        `UPDATE public.palata_requests
         SET assigned_expert_id = $1, status = 'expert_selection', updated_at = $2
         WHERE id = $3`,
        [expertId, now, requestId],
      );
    }

    // ── 6. Upsert palata_request_contacts ─────────────────────────────────
    currentStep = "check existing contact";
    const existingContactRow = (await client.query(
      `SELECT id FROM public.palata_request_contacts
       WHERE request_id = $1 AND expert_id = $2 LIMIT 1`,
      [requestId, expertId],
    )).rows[0];

    if (existingContactRow) {
      currentStep = "update contact";
      await client.query(
        `UPDATE public.palata_request_contacts
         SET revealed_at = $1, customer_email = $2, customer_phone = $3,
             expert_email = $4, expert_phone = NULL
         WHERE id = $5`,
        [now, custEmail, custPhone, expertEmail, existingContactRow.id],
      );
    } else {
      // Ignore insert errors — contacts are a convenience; match status is source of truth
      currentStep = "insert contact";
      await client.query(
        `INSERT INTO public.palata_request_contacts
           (request_id, expert_id, revealed_at,
            customer_email, customer_phone, expert_email, expert_phone)
         VALUES ($1,$2,$3,$4,$5,$6,NULL)
         ON CONFLICT DO NOTHING`,
        [requestId, expertId, now, custEmail, custPhone, expertEmail],
      );
    }

    // ── 7. Resolve action item (if provided) ──────────────────────────────
    if (actionItemId) {
      currentStep = "resolve action item";
      await client.query(
        `UPDATE public.palata_action_items
         SET is_resolved = true, status = 'resolved', resolved_at = $1
         WHERE id = $2`,
        [now, actionItemId],
      );
    }

    // ── 8. Insert action item for expert: customer_selected_you ──────────
    currentStep = "insert action item for expert";
    if (source === "dashboard") {
      await client.query(
        `INSERT INTO public.palata_action_items
           (request_id, expert_id, customer_id, assigned_to_user_id, assigned_role,
            action_type, title, description, payload, status, is_read, is_resolved)
         VALUES ($1,$2,$3,$2,'expert','customer_selected_you',
                 'Заказчик выбрал вас',
                 'Заказчик выбрал вас для работы над заказом. Ознакомьтесь с деталями и примите решение.',
                 $4,'open',false,false)`,
        [requestId, expertId, customerId,
         JSON.stringify({ customer_id: customerId, request_id: requestId })],
      );
    } else {
      await client.query(
        `INSERT INTO public.palata_action_items
           (request_id, expert_id, customer_id, assigned_to_user_id, assigned_role,
            action_type, title, description, payload, status, is_read, is_resolved)
         VALUES ($1,$2,$3,$2,'expert','customer_selected_you',$4,$5,$6,'open',false,false)`,
        [
          requestId, expertId, customerId,
          `Вас выбрали по заказу «${reqTitle}»`,
          `Заказчик выбрал вас для связи по заказу ${shortReqId}`,
          JSON.stringify({ request_id: requestId, expert_id: expertId, customer_id: customerId, contact_opened_at: now }),
        ],
      );
    }

    // ── 9. Insert status event ────────────────────────────────────────────
    currentStep = "insert status event";
    if (source === "dashboard") {
      await client.query(
        `INSERT INTO public.palata_status_events
           (entity_type, entity_id, old_status, new_status, actor_id, note)
         VALUES ('request',$1,'matching','expert_selection',null,$2)`,
        [requestId, `Заказчик выбрал эксперта: ${noteName}`],
      );
    } else {
      await client.query(
        `INSERT INTO public.palata_status_events
           (entity_type, entity_id, old_status, new_status, actor_id, note)
         VALUES ('request',$1,$2,'expert_selected_by_customer',null,$3)`,
        [requestId, oldStatus, `Заказчик выбрал эксперта ${noteName}`],
      );
    }

    await client.query("COMMIT");
    return res.json({ success: true });
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("[SELECT-EXPERT] transaction failed", {
      requestId,
      matchId,
      userId: customerId,
      source,
      step: currentStep,
      code: err.code,
      message: err.message,
      detail: err.detail,
      hint: err.hint,
      table: err.table,
      column: err.column,
      constraint: err.constraint,
    });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.post("/api/palata/requests/:requestId/select-expert", (req, res) => {
  handleSelectExpert(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[SELECT-EXPERT] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── POST /api/palata/requests/:requestId/matching/run ────────────────────────────
async function handleRunMatching(req, res) {
  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);

  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[RUN-MATCHING] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const { requestId } = req.params;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const today = new Date().toISOString().slice(0, 10);

    // ── 1. Load request ───────────────────────────────────────────────────────
    const reqRow = (await client.query(
      `SELECT id, status, customer_id, expertise_direction_id,
              region_id, requires_travel, matching_round
       FROM public.palata_requests WHERE id = $1 LIMIT 1`,
      [requestId],
    )).rows[0];

    if (!reqRow) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" });
    }

    const customerId         = reqRow.customer_id ?? null;
    const expertiseDirId     = reqRow.expertise_direction_id ?? null;
    const requiresTravel     = reqRow.requires_travel ?? false;
    const regionIds          = reqRow.region_id ? [reqRow.region_id] : [];

    // ── Inner helpers (run inside same client/transaction) ────────────────────

    // Compute nextRound from existing matches for this request
    async function getNextRound() {
      const rows = (await client.query(
        `SELECT matching_round FROM public.palata_request_matches WHERE request_id = $1`,
        [requestId],
      )).rows;
      const rounds = rows.map(r => Number(r.matching_round));
      return rounds.length > 0 ? Math.max(...rounds) + 1 : 1;
    }

    // Scoring — mirrors scoreExpert() in matching.ts one-to-one
    function scoreExpert(e) {
      const rating = e.avg_customer_rating ?? 0;
      let score = rating * 10;
      if (e.palata_registry_verified) score += 2;
      if (e.centrsudexpert_verified)  score += 2;
      score += Math.min(e.completed_orders_count, 10) * 0.1;
      if (e.decline_rate != null) score -= e.decline_rate * 5;
      return Math.round(score * 100) / 100;
    }

    // Insert one action item (same field set as createActionItem in actionItems.ts)
    async function insertActionItem(ai) {
      await client.query(
        `INSERT INTO public.palata_action_items
           (request_id, expert_id, customer_id, assigned_to_user_id, assigned_role,
            action_type, title, description, payload, status, is_read, is_resolved)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'open',false,false)`,
        [
          ai.request_id, ai.expert_id ?? null, ai.customer_id ?? null,
          ai.assigned_to_user_id, ai.assigned_role,
          ai.action_type, ai.title, ai.description,
          JSON.stringify(ai.payload ?? {}),
        ],
      );
    }

    // _handleNoExperts — mirrors the helper in matching.ts one-to-one
    async function handleNoExperts(nextRound, reason) {
      const noteMap = {
        no_direction:
          "Автоподбор: у заказа не указано направление экспертизы — подбор невозможен",
        no_region_for_travel:
          "Автоподбор: заказ с выездом, но регион не указан — подбор невозможен",
        no_valid_cert_for_direction:
          "Автоподбор: нет экспертов с действующим сертификатом по этому направлению",
        no_candidates_after_filter:
          "Автоподбор: подходящие эксперты не найдены после фильтрации (регион/выезд)",
      };

      await client.query(
        `UPDATE public.palata_requests SET status = 'matching' WHERE id = $1`,
        [requestId],
      );
      await client.query(
        `INSERT INTO public.palata_status_events
           (entity_type, entity_id, old_status, new_status, actor_id, note)
         VALUES ('request', $1, 'new', 'matching', null, $2)`,
        [requestId, noteMap[reason]],
      );
      await client.query(
        `INSERT INTO public.palata_status_events
           (entity_type, entity_id, old_status, new_status, actor_id, note)
         VALUES ('request', $1, 'matching', 'matching', null, $2)`,
        [requestId, `Автоподбор раунд ${nextRound}: эксперты не найдены`],
      );

      // Dedup: skip action items if open manual_matching_required already exists
      try {
        const existing = (await client.query(
          `SELECT id FROM public.palata_action_items
           WHERE request_id = $1
             AND action_type = 'manual_matching_required'
             AND status = 'open'
           LIMIT 1`,
          [requestId],
        )).rows;

        if (existing.length === 0) {
          if (customerId) {
            await insertActionItem({
              request_id: requestId, expert_id: null, customer_id: customerId,
              assigned_to_user_id: customerId, assigned_role: "customer",
              action_type: "manual_matching_required",
              title: "Эксперты не найдены автоматически",
              description: "По вашему заказу не удалось подобрать экспертов. Администратор займётся подбором вручную.",
              payload: { round: nextRound, reason },
            });
          }

          const admins = (await client.query(
            `SELECT id FROM public.palata_users WHERE role = 'admin' AND is_active = true`,
          )).rows;
          for (const admin of admins) {
            await insertActionItem({
              request_id: requestId, expert_id: null, customer_id: customerId,
              assigned_to_user_id: admin.id, assigned_role: "admin",
              action_type: "manual_matching_required",
              title: "Требуется ручной подбор эксперта",
              description: `Автоподбор не нашёл кандидатов (раунд ${nextRound}, причина: ${reason}). Назначьте эксперта вручную.`,
              payload: { round: nextRound, request_id: requestId, reason },
            });
          }
        }
      } catch { /* non-fatal */ }
    }

    // ── Scenario 3: no direction ──────────────────────────────────────────────
    if (!expertiseDirId) {
      const nextRound = await getNextRound();
      await handleNoExperts(nextRound, "no_direction");
      await client.query("COMMIT");
      return res.json({ success: true, matched: 0, round: nextRound, experts: [] });
    }

    // ── Scenario 5: travel but no region ─────────────────────────────────────
    if (requiresTravel && regionIds.length === 0) {
      const nextRound = await getNextRound();
      await handleNoExperts(nextRound, "no_region_for_travel");
      await client.query("COMMIT");
      return res.json({ success: true, matched: 0, round: nextRound, experts: [] });
    }

    // ── 2. Previous matches ───────────────────────────────────────────────────
    const prevMatches = (await client.query(
      `SELECT expert_id, matching_round, status
       FROM public.palata_request_matches WHERE request_id = $1`,
      [requestId],
    )).rows;

    const declinedIds = new Set(
      prevMatches.filter(m => m.status === "declined" || m.status === "withdrawn")
                 .map(m => m.expert_id),
    );
    const activelyProposedIds = new Set(
      prevMatches.filter(m => !["declined","withdrawn","closed_by_other_expert"].includes(m.status))
                 .map(m => m.expert_id),
    );
    const rounds = prevMatches.map(m => Number(m.matching_round));
    const nextRound = rounds.length > 0 ? Math.max(...rounds) + 1 : 1;

    // ── 3. Qualified experts by certificate ───────────────────────────────────
    const certRows = (await client.query(
      `SELECT ec.expert_id
       FROM public.palata_expert_certificates ec
       WHERE ec.status = 'verified'
         AND ec.cert_valid_to >= $1
         AND ec.cert_direction_ids @> ARRAY[$2::uuid]`,
      [today, expertiseDirId],
    )).rows;

    const qualifiedExpertIds = new Set(certRows.map(r => r.expert_id));
    const qualifiedIdList = [...qualifiedExpertIds].filter(
      id => !declinedIds.has(id) && !activelyProposedIds.has(id),
    );

    if (qualifiedIdList.length === 0) {
      if (activelyProposedIds.size > 0) {
        await client.query("COMMIT");
        return res.json({ success: true, matched: 0, round: nextRound, experts: [] });
      }
      await handleNoExperts(nextRound, "no_valid_cert_for_direction");
      await client.query("COMMIT");
      return res.json({ success: true, matched: 0, round: nextRound, experts: [] });
    }

    // ── 4. Expert profiles (accepts_requests = true) ──────────────────────────
    const profileRows = (await client.query(
      `SELECT user_id, business_trip_ready, avg_customer_rating, completed_orders_count,
              decline_rate, palata_registry_verified, centrsudexpert_verified
       FROM public.palata_expert_profiles
       WHERE user_id = ANY($1) AND accepts_requests = true`,
      [qualifiedIdList],
    )).rows;

    // ── 5. Regions for non-trip-ready experts (travel orders only) ────────────
    const expertRegionMap = new Map();
    if (requiresTravel && profileRows.length > 0) {
      const nonTripReadyIds = profileRows.filter(e => !e.business_trip_ready).map(e => e.user_id);
      if (nonTripReadyIds.length > 0) {
        const regRows = (await client.query(
          `SELECT expert_id, region_id
           FROM public.palata_expert_regions WHERE expert_id = ANY($1)`,
          [nonTripReadyIds],
        )).rows;
        for (const row of regRows) {
          if (!expertRegionMap.has(row.expert_id)) expertRegionMap.set(row.expert_id, new Set());
          expertRegionMap.get(row.expert_id).add(row.region_id);
        }
      }
    }

    // ── 6. Filter + score ─────────────────────────────────────────────────────
    const requestRegionSet = new Set(regionIds);
    const candidates = [];
    for (const e of profileRows) {
      if (requiresTravel && !e.business_trip_ready) {
        const expertRegions = expertRegionMap.get(e.user_id) ?? new Set();
        let regionMatch = false;
        for (const rid of requestRegionSet) {
          if (expertRegions.has(rid)) { regionMatch = true; break; }
        }
        if (!regionMatch) continue;
      }
      candidates.push({ expertId: e.user_id, score: scoreExpert(e) });
    }

    if (candidates.length === 0) {
      if (activelyProposedIds.size > 0) {
        await client.query("COMMIT");
        return res.json({ success: true, matched: 0, round: nextRound, experts: [] });
      }
      await handleNoExperts(nextRound, "no_candidates_after_filter");
      await client.query("COMMIT");
      return res.json({ success: true, matched: 0, round: nextRound, experts: [] });
    }

    // ── 7. Sort desc by score, take top 5 ────────────────────────────────────
    candidates.sort((a, b) => b.score - a.score);
    const selected = candidates.slice(0, 5);

    // ── 8. Insert matches (DB unique constraint prevents duplicates) ──────────
    for (const s of selected) {
      await client.query(
        `INSERT INTO public.palata_request_matches
           (request_id, expert_id, matching_round, status)
         VALUES ($1, $2, $3, 'proposed')
         ON CONFLICT DO NOTHING`,
        [requestId, s.expertId, nextRound],
      );
    }

    // ── 9. Update request ─────────────────────────────────────────────────────
    await client.query(
      `UPDATE public.palata_requests
       SET status = 'expert_selection', matching_round = $1
       WHERE id = $2`,
      [nextRound, requestId],
    );

    // ── 10. Status event ──────────────────────────────────────────────────────
    await client.query(
      `INSERT INTO public.palata_status_events
         (entity_type, entity_id, old_status, new_status, actor_id, note)
       VALUES ('request', $1, 'new', 'expert_selection', null, $2)`,
      [requestId, `Автоподбор раунд ${nextRound}: ${selected.length} эксперт(ов) предложено`],
    );

    // ── 11. Action item for customer (non-fatal) ──────────────────────────────
    if (customerId) {
      const n = selected.length;
      const suffix = n < 5 ? "а" : "ов";
      try {
        await insertActionItem({
          request_id: requestId, expert_id: null, customer_id: customerId,
          assigned_to_user_id: customerId, assigned_role: "customer",
          action_type: "experts_matched",
          title: "Подобраны эксперты для вашего заказа",
          description: `Система подобрала ${n} эксперт${suffix}. Ознакомьтесь с профилями и выберите подходящего эксперта.`,
          payload: {
            request_id: requestId,
            matched_experts_count: n,
            expert_ids: selected.map(s => s.expertId),
            round: nextRound,
          },
        });
      } catch { /* non-fatal */ }
    }

    await client.query("COMMIT");
    return res.json({ success: true, matched: selected.length, round: nextRound, experts: selected });
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("[RUN-MATCHING] tx failed", { stack: err.stack });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.post("/api/palata/requests/:requestId/matching/run", (req, res) => {
  handleRunMatching(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[RUN-MATCHING] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── POST /api/palata/requests/:requestId/decline ─────────────────────────────────
async function handleDeclineRequest(req, res) {
  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);

  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[DECLINE-REQUEST] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const expertId = meBody.user.id;
  const { requestId } = req.params;
  const {
    reason,
    note = null,
    matchId: bodyMatchId = null,
    customerId: bodyCustomerId = null,
    expertName = null,
    requestTitle = null,
    actionItemId = null,
  } = req.body ?? {};

  if (!reason) {
    return res.status(400).json({ success: false, error: "MISSING_REASON" });
  }

  // Фактические значения enum public.palata_decline_reason в Selectel.
  // Устаревшие ключи сохранены для обратной совместимости со старыми записями Supabase.
  const DECLINE_LABEL_RU = {
    busy:                  "Занят",
    not_my_specialization: "Вне компетенции",
    wrong_region:          "Регион не подходит",
    price:                 "Цена / условия",
    other:                 "Другое",
    // backward compat — старые записи из Supabase
    not_competent:         "Вне компетенции",
    location:              "Регион не подходит",
    conflict:              "Конфликт интересов",
    conditions:            "Условия не подходят",
  };

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const now = new Date().toISOString();

    // 0. Load request with row-level lock — authoritative status check
    const reqStatusRow = (await client.query(
      `SELECT id, status, customer_id
       FROM public.palata_requests
       WHERE id = $1
       FOR UPDATE`,
      [requestId],
    )).rows[0];
    if (!reqStatusRow) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" });
    }

    // 1. Resolve match id and load current match status
    let matchId = bodyMatchId;
    let matchStatus = null;
    if (matchId) {
      const mRow = (await client.query(
        `SELECT id, status FROM public.palata_request_matches
         WHERE id = $1 AND request_id = $2 AND expert_id = $3 LIMIT 1`,
        [matchId, requestId, expertId],
      )).rows[0];
      if (!mRow) {
        await client.query("ROLLBACK");
        return res.status(404).json({ success: false, error: "Match record not found" });
      }
      matchStatus = mRow.status;
    } else {
      const mRow = (await client.query(
        `SELECT id, status FROM public.palata_request_matches
         WHERE request_id = $1 AND expert_id = $2
         ORDER BY matching_round DESC, proposed_at DESC LIMIT 1`,
        [requestId, expertId],
      )).rows[0];
      if (!mRow) {
        await client.query("ROLLBACK");
        return res.status(404).json({ success: false, error: "Match record not found" });
      }
      matchId = mRow.id;
      matchStatus = mRow.status;
    }

    // Guard: block stale / conflicting decline attempts
    {
      const g = guardDecline(reqStatusRow.status, matchStatus);
      if (g) {
        await client.query("ROLLBACK");
        return res.status(409).json({ success: false, ...g });
      }
    }

    // 2. Update match → declined, guarded by allowable source statuses in WHERE
    const updateResult = await client.query(
      `UPDATE public.palata_request_matches
       SET status = 'declined', decline_reason = $1, decline_note = $2, responded_at = $3
       WHERE id = $4 AND request_id = $5 AND expert_id = $6
         AND status NOT IN ('accepted_work','completed','closed_by_other_expert','declined')
       RETURNING id`,
      [reason, note || null, now, matchId, requestId, expertId],
    );
    if (updateResult.rowCount === 0) {
      // Race: another transaction changed match status between our SELECT FOR UPDATE and this UPDATE
      await client.query("ROLLBACK");
      return res.status(409).json({
        success: false,
        code: "MATCH_ALREADY_RESOLVED",
        freshStatus: matchStatus,
        error: "Действие больше недоступно, статус заказа изменился. Обновите страницу",
      });
    }

    // 3. Resolve customer_id (use provided or from already-loaded request row)
    const customerId = bodyCustomerId ?? reqStatusRow.customer_id;

    // 4. Resolve action item if provided
    if (actionItemId) {
      await client.query(
        `UPDATE public.palata_action_items
         SET is_resolved = true, status = 'resolved', resolved_at = $1
         WHERE id = $2`,
        [now, actionItemId],
      );
    }

    // 5. Notify customer via action item (if customerId present)
    if (customerId) {
      const declineLabel = DECLINE_LABEL_RU[reason] ?? reason;
      const orderRef = requestTitle
        ? `вашем заказе «${requestTitle}»`
        : "вашем заказе";
      const description = expertName
        ? `Эксперт ${expertName} отказался от участия в ${orderRef}.`
        : `Эксперт отказался от участия в ${orderRef}.`;
      await client.query(
        `INSERT INTO public.palata_action_items
           (request_id, expert_id, customer_id, assigned_to_user_id, assigned_role,
            action_type, title, description, payload, status, is_read, is_resolved)
         VALUES ($1,$2,$3,$3,'customer','expert_declined',
                 'Эксперт отказался от заказа',$4,$5,'open',false,false)`,
        [
          requestId, expertId, customerId,
          description,
          JSON.stringify({
            request_id: requestId,
            expert_id: expertId,
            expert_name: expertName,
            decline_reason: declineLabel,
            decline_note: note || null,
          }),
        ],
      );
    }

    // 6. Check allDeclined — status event only fires on real transition to matching.
    //    If other experts remain active, request stays in expert_selection (no event).
    const matchesRows = (await client.query(
      `SELECT id, status FROM public.palata_request_matches
       WHERE request_id = $1
         AND status NOT IN ('closed_by_other_expert','withdrawn')`,
      [requestId],
    )).rows;

    const allDeclined =
      matchesRows.length > 0 &&
      matchesRows.every(m => m.status === "declined" || m.status === "withdrawn");

    let requestData = null;
    if (allDeclined) {
      // All experts declined — write status event for real transition to matching
      await client.query(
        `INSERT INTO public.palata_status_events
           (entity_type, entity_id, old_status, new_status, actor_id, note)
         VALUES ('request', $1, 'expert_selection', 'matching', null, 'Все эксперты отказались, заказ возвращён в подбор')`,
        [requestId],
      );
      const rdRow = (await client.query(
        `SELECT expertise_direction_id, region_id, requires_travel, customer_id
         FROM public.palata_requests WHERE id = $1 LIMIT 1`,
        [requestId],
      )).rows[0];
      if (rdRow) {
        requestData = {
          expertise_direction_id: rdRow.expertise_direction_id ?? null,
          region_id: rdRow.region_id ?? null,
          requires_travel: rdRow.requires_travel ?? false,
          customer_id: rdRow.customer_id ?? null,
        };
      }
    }

    await client.query("COMMIT");
    return res.json({ success: true, allDeclined, requestData });
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("[DECLINE-REQUEST] tx failed", { stack: err.stack });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.post("/api/palata/requests/:requestId/decline", (req, res) => {
  handleDeclineRequest(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[DECLINE-REQUEST] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── POST /api/palata/requests/:requestId/apply-market ────────────────────────────
async function handleApplyMarket(req, res) {
  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);

  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[APPLY-MARKET] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const expertId = meBody.user.id;
  const { requestId } = req.params;
  const { date } = req.body ?? {};

  if (!date) {
    return res.status(400).json({ success: false, error: "MISSING_DATE" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const now = new Date().toISOString();

    // 1. Load request — guard in_work, get customer_id
    const requestRow = (await client.query(
      `SELECT id, status, customer_id FROM public.palata_requests WHERE id = $1 FOR UPDATE`,
      [requestId],
    )).rows[0];

    if (!requestRow) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" });
    }
    // Guard: block if request is already active or closed
    {
      const g = guardExpertProposeDate(requestRow.status);
      if (g) {
        await client.query("ROLLBACK");
        return res.status(409).json({ success: false, ...g });
      }
    }

    // 2. Get expert full_name for action item description
    const expertRow = (await client.query(
      `SELECT full_name FROM public.palata_users WHERE id = $1 LIMIT 1`,
      [expertId],
    )).rows[0];
    const expertName = expertRow?.full_name ?? "Эксперт";

    // 3. Check existing match, then upsert
    const existingMatch = (await client.query(
      `SELECT id FROM public.palata_request_matches
       WHERE request_id = $1 AND expert_id = $2 LIMIT 1`,
      [requestId, expertId],
    )).rows[0];

    if (existingMatch) {
      await client.query(
        `UPDATE public.palata_request_matches
         SET status = 'can_start_from', can_start_from_date = $1, responded_at = $2
         WHERE id = $3`,
        [date, now, existingMatch.id],
      );
    } else {
      await client.query(
        `INSERT INTO public.palata_request_matches
           (request_id, expert_id, status, can_start_from_date, matching_round, responded_at)
         VALUES ($1, $2, 'can_start_from', $3, 99, $4)`,
        [requestId, expertId, date, now],
      );
    }

    // 4. Status event
    const fmtRu = (d) => new Date(d).toLocaleDateString("ru-RU", { day: "2-digit", month: "long", year: "numeric" });
    await client.query(
      `INSERT INTO public.palata_status_events
         (entity_type, entity_id, old_status, new_status, actor_id, note)
       VALUES ('match', $1, 'market', 'can_start_from', null, $2)`,
      [requestId, `Эксперт откликнулся с рынка, может начать с ${date}`],
    );

    // 5. Action item for customer (if customer_id present)
    const customerId = requestRow.customer_id;
    if (customerId) {
      await client.query(
        `INSERT INTO public.palata_action_items
           (request_id, expert_id, customer_id, assigned_to_user_id, assigned_role,
            action_type, title, description, payload, status, is_read, is_resolved)
         VALUES ($1,$2,$3,$3,'customer','expert_can_start_from',
                 'Эксперт предложил дату начала',$4,$5,'open',false,false)`,
        [
          requestId, expertId, customerId,
          `${expertName} может начать работу с ${fmtRu(date)}`,
          JSON.stringify({ request_id: requestId, expert_id: expertId, can_start_from: date, expert_name: expertName }),
        ],
      );
    }

    await client.query("COMMIT");
    return res.json({ success: true });
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("[APPLY-MARKET] tx failed", { stack: err.stack });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.post("/api/palata/requests/:requestId/apply-market", (req, res) => {
  handleApplyMarket(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[APPLY-MARKET] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── POST /api/palata/requests/:requestId/start-date/check ────────────────────────
async function handleCheckStartDate(req, res) {
  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);

  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[CHECK-START-DATE] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const customerId = meBody.user.id;
  const { requestId } = req.params;
  const { actionItemId } = req.body ?? {};

  if (!actionItemId) {
    return res.status(400).json({ success: false, error: "MISSING_PARAMS" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const requestRow = (await client.query(
      `SELECT id, status, customer_id FROM public.palata_requests WHERE id = $1 LIMIT 1`,
      [requestId],
    )).rows[0];

    if (!requestRow) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" });
    }
    if (requestRow.customer_id !== customerId) {
      await client.query("ROLLBACK");
      return res.status(403).json({ success: false, error: "NOT_OWNER" });
    }

    if (requestRow.status === "in_work") {
      await client.query(
        `UPDATE public.palata_action_items
         SET is_resolved = true, status = 'resolved', resolved_at = $1
         WHERE id = $2`,
        [new Date().toISOString(), actionItemId],
      );
      await client.query("COMMIT");
      return res.json({ success: true, alreadyInWork: true });
    }

    await client.query("COMMIT");
    return res.json({ success: true, alreadyInWork: false });
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("[CHECK-START-DATE] tx failed", { stack: err.stack });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.post("/api/palata/requests/:requestId/start-date/check", (req, res) => {
  handleCheckStartDate(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[CHECK-START-DATE] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── POST /api/palata/requests/:requestId/start-date/approve ──────────────────────
async function handleApprovStartDate(req, res) {
  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);

  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[APPROVE-START-DATE] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const customerId = meBody.user.id;
  const { requestId } = req.params;
  const { actionItemId, expertId, canStartFrom = null } = req.body ?? {};

  if (!actionItemId || !expertId) {
    return res.status(400).json({ success: false, error: "MISSING_PARAMS" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const now = new Date().toISOString();

    // 1. Load request, verify ownership
    const requestRow = (await client.query(
      `SELECT id, status, customer_id FROM public.palata_requests WHERE id = $1 FOR UPDATE`,
      [requestId],
    )).rows[0];

    if (!requestRow) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" });
    }
    if (requestRow.customer_id !== customerId) {
      await client.query("ROLLBACK");
      return res.status(403).json({ success: false, error: "NOT_OWNER" });
    }

    // Guard: request already in_work — resolve stale action item, return soft guard
    // (preserved behaviour: frontend handles alreadyInWork:true gracefully)
    if (requestRow.status === "in_work") {
      await client.query(
        `UPDATE public.palata_action_items
         SET is_resolved = true, status = 'resolved', resolved_at = $1
         WHERE id = $2`,
        [now, actionItemId],
      );
      await client.query("COMMIT");
      return res.json({ success: true, alreadyInWork: true });
    }
    // Guard: hard 409 for completed / cancelled — action no longer makes sense
    if (requestRow.status === "completed" || requestRow.status === "cancelled") {
      await client.query(
        `UPDATE public.palata_action_items
         SET is_resolved = true, status = 'resolved', resolved_at = $1
         WHERE id = $2`,
        [now, actionItemId],
      );
      await client.query("COMMIT");
      return res.status(409).json({
        success: false,
        code: "REQUEST_STATUS_CONFLICT",
        freshStatus: requestRow.status,
        error: "Действие больше недоступно, статус заказа изменился. Обновите страницу",
      });
    }

    // 2. Resolve customer's action item (expert_can_start_from)
    await client.query(
      `UPDATE public.palata_action_items
       SET is_resolved = true, status = 'resolved', resolved_at = $1
       WHERE id = $2`,
      [now, actionItemId],
    );

    // 3. Action item for expert: you_are_approved_for_work
    await client.query(
      `INSERT INTO public.palata_action_items
         (request_id, expert_id, customer_id, assigned_to_user_id, assigned_role,
          action_type, title, description, payload, status, is_read, is_resolved)
       VALUES ($1,$2,$3,$2,'expert','you_are_approved_for_work',
               'Вы назначены на заказ',
               'Заказчик подтвердил выбор вас как исполнителя. Подтвердите готовность взять заказ в работу.',
               $4,'open',false,false)`,
      [
        requestId, expertId, customerId,
        JSON.stringify({ can_start_from: canStartFrom, start_date: canStartFrom, customer_id: customerId }),
      ],
    );

    // 4. Status event
    await client.query(
      `INSERT INTO public.palata_status_events
         (entity_type, entity_id, old_status, new_status, actor_id, note)
       VALUES ('request',$1,'expert_selection','expert_selection',null,'customer_approved_start_date')`,
      [requestId],
    );

    await client.query("COMMIT");
    return res.json({ success: true });
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("[APPROVE-START-DATE] tx failed", { stack: err.stack });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.post("/api/palata/requests/:requestId/start-date/approve", (req, res) => {
  handleApprovStartDate(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[APPROVE-START-DATE] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── POST /api/palata/requests/:requestId/start-date/decline ──────────────────────
async function handleDeclineStartDate(req, res) {
  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);

  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[DECLINE-START-DATE] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const customerId = meBody.user.id;
  const { requestId } = req.params;
  const { actionItemId, expertId } = req.body ?? {};

  if (!actionItemId || !expertId) {
    return res.status(400).json({ success: false, error: "MISSING_PARAMS" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const now = new Date().toISOString();
    const shortReqId = `#${requestId.slice(0, 8).toUpperCase()}`;

    // 1. Verify request ownership and load status with row-level lock
    const requestRow = (await client.query(
      `SELECT id, status, customer_id FROM public.palata_requests WHERE id = $1 FOR UPDATE`,
      [requestId],
    )).rows[0];

    if (!requestRow) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" });
    }
    if (requestRow.customer_id !== customerId) {
      await client.query("ROLLBACK");
      return res.status(403).json({ success: false, error: "NOT_OWNER" });
    }

    // Guard: block on in_work / completed / cancelled — resolve stale action item first
    {
      const g = guardDeclineStartDate(requestRow.status);
      if (g) {
        // Silently resolve the stale action item so it doesn't linger in the UI
        await client.query(
          `UPDATE public.palata_action_items
           SET is_resolved = true, status = 'resolved', resolved_at = $1
           WHERE id = $2 AND request_id = $3 AND assigned_to_user_id = $4 AND is_resolved = false`,
          [now, actionItemId, requestId, customerId],
        );
        await client.query("COMMIT");
        return res.status(409).json({ success: false, ...g });
      }
    }

    // 2. Match → customer_declined_start_date
    await client.query(
      `UPDATE public.palata_request_matches
       SET status = 'customer_declined_start_date', decline_reason = 'customer_declined_date'
       WHERE request_id = $1 AND expert_id = $2`,
      [requestId, expertId],
    );

    // 3. Resolve customer's action item (expert_can_start_from)
    await client.query(
      `UPDATE public.palata_action_items
       SET is_resolved = true, status = 'resolved', resolved_at = $1
       WHERE id = $2`,
      [now, actionItemId],
    );

    // 4. Action item for customer: choose_another_expert
    await client.query(
      `INSERT INTO public.palata_action_items
         (request_id, expert_id, customer_id, assigned_to_user_id, assigned_role,
          action_type, title, description, payload, status, is_read, is_resolved)
       VALUES ($1,$2,$3,$3,'customer','choose_another_expert',
               'Выберите другого эксперта',$4,$5,'open',false,false)`,
      [
        requestId, expertId, customerId,
        `Вы можете выбрать другого эксперта из ранее подобранных по заказу ${shortReqId}`,
        JSON.stringify({ request_id: requestId, excluded_expert_id: expertId }),
      ],
    );

    // 5. Action item for expert: customer_declined_start_date
    await client.query(
      `INSERT INTO public.palata_action_items
         (request_id, expert_id, customer_id, assigned_to_user_id, assigned_role,
          action_type, title, description, payload, status, is_read, is_resolved)
       VALUES ($1,$2,$3,$2,'expert','customer_declined_start_date',
               'Заказчик отклонил предложенную дату',$4,$5,'open',false,false)`,
      [
        requestId, expertId, customerId,
        `Заказчик не согласился с предложенной вами датой начала по заказу ${shortReqId}. Ваша заявка отклонена.`,
        JSON.stringify({ request_id: requestId }),
      ],
    );

    // 6. Status event
    await client.query(
      `INSERT INTO public.palata_status_events
         (entity_type, entity_id, old_status, new_status, actor_id, note)
       VALUES ('request',$1,'expert_selection','expert_selection',null,'customer_declined_start_date')`,
      [requestId],
    );

    await client.query("COMMIT");
    return res.json({ success: true });
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("[DECLINE-START-DATE] tx failed", { stack: err.stack });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.post("/api/palata/requests/:requestId/start-date/decline", (req, res) => {
  handleDeclineStartDate(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[DECLINE-START-DATE] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── GET /api/palata/requests/customer — customer's own request list ──────────────
async function handleCustomerRequests(req, res) {
  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);

  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[CUSTOMER-REQUESTS] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const authUserId = meBody.user.id;
  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      `SELECT id, title, status, expertise_type, expertise_direction_id, matching_round, urgency, created_at
       FROM public.palata_requests
       WHERE customer_id = $1
       ORDER BY created_at DESC`,
      [authUserId],
    );
    return res.json({ success: true, rows });
  } catch (err) {
    console.error("[CUSTOMER-REQUESTS] query failed", { stack: err.stack });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.get("/api/palata/requests/customer", (req, res) => {
  handleCustomerRequests(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[CUSTOMER-REQUESTS] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── GET /api/palata/requests/expert/matches — expert's matches with embedded request info ──
async function handleExpertMatches(req, res) {
  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);

  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[EXPERT-MATCHES] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const authUserId = meBody.user.id;
  const statusFilter = typeof req.query.status === "string" && req.query.status.length > 0
    ? req.query.status : null;

  const client = await pool.connect();
  try {
    const params = [authUserId];
    const statusClause = statusFilter ? `AND m.status = $${params.push(statusFilter)}` : "";
    const { rows } = await client.query(
      `SELECT
         m.id, m.request_id, m.status, m.matching_round, m.decline_reason, m.responded_at,
         JSON_BUILD_OBJECT(
           'title',                  r.title,
           'expertise_type',         r.expertise_type,
           'expertise_direction_id', r.expertise_direction_id,
           'description',            r.description,
           'urgency',                r.urgency,
           'customer_id',            r.customer_id,
           'requires_travel',        r.requires_travel,
           'status',                 r.status,
           'region_id',              r.region_id
         ) AS palata_requests
       FROM public.palata_request_matches m
       JOIN public.palata_requests r ON r.id = m.request_id
       WHERE m.expert_id = $1 ${statusClause}
       ORDER BY m.matching_round ASC`,
      params,
    );
    return res.json({ success: true, rows });
  } catch (err) {
    console.error("[EXPERT-MATCHES] query failed", { stack: err.stack });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.get("/api/palata/requests/expert/matches", (req, res) => {
  handleExpertMatches(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EXPERT-MATCHES] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── GET /api/palata/requests/expert/market — market orders + expert's own match statuses ──
async function handleExpertMarket(req, res) {
  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);

  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[EXPERT-MARKET] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const authUserId = meBody.user.id;
  const client = await pool.connect();
  try {
    const [ordersRes, matchesRes] = await Promise.all([
      client.query(
        `SELECT id, title, status, expertise_direction_id, region_id, requires_travel, description, created_at, customer_id
         FROM public.palata_requests
         WHERE status NOT IN ('cancelled', 'completed', 'in_work')
         ORDER BY created_at DESC
         LIMIT 200`,
      ),
      client.query(
        `SELECT request_id, expert_id, status
         FROM public.palata_request_matches
         WHERE expert_id = $1`,
        [authUserId],
      ),
    ]);
    return res.json({ success: true, orders: ordersRes.rows, myMatches: matchesRes.rows });
  } catch (err) {
    console.error("[EXPERT-MARKET] query failed", { stack: err.stack });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.get("/api/palata/requests/expert/market", (req, res) => {
  handleExpertMarket(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[EXPERT-MARKET] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── GET /api/palata/admin/requests — admin list of all requests ──────────────────
async function handleAdminRequests(req, res) {
  const admin = await requireAdmin(req);
  if (!admin.ok) return res.status(admin.status).json({ success: false, error: admin.error });

  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      `SELECT id, title, status, expertise_type, expertise_direction_id, matching_round, budget_min, budget_max, created_at
       FROM public.palata_requests
       ORDER BY created_at DESC`,
    );
    return res.json({ success: true, rows });
  } catch (err) {
    console.error("[ADMIN-REQUESTS] query failed", { stack: err.stack });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.get("/api/palata/admin/requests", (req, res) => {
  handleAdminRequests(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[ADMIN-REQUESTS] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── POST /api/palata/requests — create a new request (palata_requests + status event) ──

async function handleCreateRequest(req, res) {
  // ── Body size guard (64 KB) ────────────────────────────────────────────────
  const _clHeader = parseInt(req.headers["content-length"] ?? "0", 10);
  if (_clHeader > MAX_BODY_BYTES) {
    return res.status(413).json({ success: false, error: "Размер запроса превышает допустимый." });
  }
  const _actualBodyBytes = Buffer.byteLength(JSON.stringify(req.body ?? {}), "utf8");
  if (_actualBodyBytes > MAX_BODY_BYTES) {
    return res.status(413).json({ success: false, error: "Размер запроса превышает допустимый." });
  }

  // ── IP rate limit (10 req / 60 min) — checked before auth ─────────────────
  const _clientIp  = getClientIp(req);
  const _ipKey     = "req-ip:" + _clientIp;
  const _ipCheck   = checkLimit(_ipKey, REQ_IP_MAX, REQ_WINDOW_MS);
  if (!_ipCheck.allowed) {
    logFirstBlock(_ipKey, "create-request");
    const { body: limitBody, retryAfterSeconds } = makeLimitResponse(_ipCheck.retryAfterMs);
    res.set("Retry-After", String(retryAfterSeconds));
    return res.status(429).json(limitBody);
  }

  // 1. Optional Bearer auth: resolve customer_id from token if present
  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  let customerId = null;
  if (hasToken) {
    const token = authHeader.slice(7);
    try {
      const meRes = await fetchAuthMe(token);
      const meBody = await meRes.json().catch(() => null);
      if (meRes.status === 200 && meBody?.success === true && meBody?.user?.id) {
        customerId = meBody.user.id;
      }
    } catch (authErr) {
      console.warn("[REQUEST-CREATE] auth/me failed, treating as anonymous", { message: authErr.message });
    }
  }

  // ── User rate limit (5 req / 60 min) — applied after auth, if authenticated
  if (customerId) {
    const userKey   = "req-u:" + customerId;
    const userCheck = checkLimit(userKey, REQ_USER_MAX, REQ_WINDOW_MS);
    if (!userCheck.allowed) {
      logFirstBlock(userKey, "create-request");
      const { body: limitBody, retryAfterSeconds } = makeLimitResponse(userCheck.retryAfterMs);
      res.set("Retry-After", String(retryAfterSeconds));
      return res.status(429).json(limitBody);
    }
  }

  // 2. Validate body
  const body = req.body ?? {};
  const {
    expertise_direction_id,
    region_id,
    description,
    customer_name,
    customer_phone,
    customer_email,
    urgency,
    requires_travel,
    materials_available,
  } = body;

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  if (!expertise_direction_id || !UUID_RE.test(String(expertise_direction_id))) {
    return res.status(400).json({ success: false, error: "VALIDATION_FAILED", message: "expertise_direction_id обязателен и должен быть UUID" });
  }
  if (!region_id || !UUID_RE.test(String(region_id))) {
    return res.status(400).json({ success: false, error: "VALIDATION_FAILED", message: "region_id обязателен и должен быть UUID" });
  }
  if (!description || !String(description).trim()) {
    return res.status(400).json({ success: false, error: "VALIDATION_FAILED", message: "description обязателен" });
  }
  if (!customer_name || !String(customer_name).trim()) {
    return res.status(400).json({ success: false, error: "VALIDATION_FAILED", message: "customer_name обязателен" });
  }
  const phoneVal = customer_phone ? String(customer_phone).trim() : "";
  const emailVal = customer_email ? String(customer_email).trim() : "";
  if (!phoneVal && !emailVal) {
    return res.status(400).json({ success: false, error: "VALIDATION_FAILED", message: "Необходимо указать хотя бы один из: customer_phone, customer_email" });
  }
  const VALID_URGENCY = ["normal", "urgent", "very_urgent"];
  const resolvedUrgency = urgency ?? "normal";
  if (!VALID_URGENCY.includes(String(resolvedUrgency))) {
    return res.status(400).json({ success: false, error: "VALIDATION_FAILED", message: "urgency должен быть одним из: normal, urgent, very_urgent" });
  }
  const resolvedRequiresTravel = Boolean(requires_travel);

  if (!pool) {
    return res.status(503).json({ success: false, error: "DB_UNAVAILABLE", message: "База данных недоступна" });
  }

  // 2.5. Server-side direction guard ────────────────────────────────────────
  // Verifies the direction UUID matches the single allowed direction.
  // Semantic / local-marker analysis of the description is done exclusively
  // by POST /api/ai-detect-direction before the frontend calls this endpoint.
  // Duplicating that check here caused AI-approved requests to be rejected
  // when the description used synonyms not present in the hardcoded marker list.
  {
    const constructionDir = await getConstructionDirection(pool);

    if (!constructionDir) {
      console.warn("[AI-DIRECTION-GUARD]", {
        directionId: String(expertise_direction_id),
        allowed: false, rejectionCode: "DIRECTION_LOOKUP_FAILED",
      });
      return res.status(503).json({ success: false, error: "DB_UNAVAILABLE", message: "Конфигурация направлений недоступна" });
    }

    if (String(expertise_direction_id) !== constructionDir.id) {
      console.log("[AI-DIRECTION-GUARD]", {
        directionId: String(expertise_direction_id),
        allowed: false, rejectionCode: "UNSUPPORTED_EXPERTISE",
      });
      return res.status(422).json({
        success: false,
        code: "UNSUPPORTED_EXPERTISE",
        error: "На платформе пока нет экспертов по указанному направлению",
      });
    }

    console.log("[AI-DIRECTION-GUARD]", {
      directionId: constructionDir.id,
      allowed: true, rejectionCode: null,
    });
  }

  // 3. Transaction: INSERT palata_requests + INSERT palata_status_events
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const newId = randomUUID();
    const newTitle = "Заказ " + newId.slice(0, 8).toUpperCase();

    const insertRes = await client.query(
      `INSERT INTO public.palata_requests (
         id,
         customer_id,
         status,
         title,
         description,
         expertise_direction_id,
         region_id,
         urgency,
         requires_travel,
         materials_available,
         customer_name,
         customer_phone,
         customer_email
       ) VALUES ($1, $2, 'new', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING id, region_id, title`,
      [
        newId,
        customerId,
        newTitle,
        String(description).trim() || null,
        String(expertise_direction_id),
        String(region_id),
        String(resolvedUrgency),
        resolvedRequiresTravel,
        materials_available ? String(materials_available).trim() || null : null,
        String(customer_name).trim(),
        phoneVal || null,
        emailVal || null,
      ]
    );

    const row = insertRes.rows[0];

    await client.query(
      `INSERT INTO public.palata_status_events
         (entity_type, entity_id, old_status, new_status, actor_id, note)
       VALUES ('request', $1, NULL, 'new', $2, NULL)`,
      [row.id, customerId]
    );

    await client.query("COMMIT");

    console.log("[REQUEST-CREATE] success", { requestId: row.id, customerId });
    return res.status(201).json({
      success: true,
      request: {
        id: row.id,
        region_id: row.region_id,
        title: row.title,
      },
    });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("[REQUEST-CREATE] error", { message: err.message, code: err.code });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.post("/api/palata/requests", (req, res) => {
  if (process.env.PALATA_PILOT === "1") {
    return res.status(409).json({ success:false, message:"Откройте новую форму обращения в кабинете." });
  }
  handleCreateRequest(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[REQUEST-CREATE] unhandled error", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── GET /api/palata/requests?ids=id1,id2,... ─────────────────────────────────
// Returns id, title, status, customer_id, assigned_expert_id for the requested IDs.
// Auth required. Admin → any IDs. Non-admin → only requests they own or have matches in.
async function handleRequestsList(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }

  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);

  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[REQUESTS-LIST] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const callerId = meBody.user.id;
  const idsRaw = typeof req.query?.ids === "string" ? req.query.ids.trim() : "";
  const requestedIds = idsRaw ? idsRaw.split(",").map(s => s.trim()).filter(Boolean) : [];
  if (requestedIds.length === 0) {
    return res.status(400).json({ success: false, error: "MISSING_IDS" });
  }

  console.log("[REQUESTS-LIST] list", { callerId, count: requestedIds.length });

  try {
    const callerRow = (await pool.query(
      `SELECT role FROM public.palata_users WHERE id = $1 LIMIT 1`,
      [callerId],
    )).rows[0];
    const isAdmin = callerRow?.role === "admin";

    let allowedIds;
    if (isAdmin) {
      allowedIds = requestedIds;
    } else {
      const verifiedRows = (await pool.query(
        `SELECT id FROM public.palata_requests
         WHERE id = ANY($1::uuid[])
           AND (customer_id = $2 OR assigned_expert_id = $2
                OR id IN (
                  SELECT request_id FROM public.palata_request_matches WHERE expert_id = $2
                ))`,
        [requestedIds, callerId],
      )).rows;
      allowedIds = verifiedRows.map(r => r.id);
    }

    if (allowedIds.length === 0) {
      return res.json({ success: true, rows: [] });
    }

    const { rows } = await pool.query(
      `SELECT id, title, status, customer_id, assigned_expert_id
       FROM public.palata_requests WHERE id = ANY($1::uuid[])`,
      [allowedIds],
    );

    console.log("[REQUESTS-LIST] success", { callerId, returned: rows.length });
    return res.json({ success: true, rows });
  } catch (err) {
    console.error("[REQUESTS-LIST] error", { stack: err.stack });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

app.get("/api/palata/requests", (req, res) => {
  handleRequestsList(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[REQUESTS-LIST] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── GET /api/palata/admin/requests/metrics ────────────────────────────────────
// Admin only. Returns all requests + request_matches + completed status events.
async function handleAdminMetrics(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }

  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);

  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[ADMIN-METRICS] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const callerId = meBody.user.id;
  const callerRow = (await pool.query(
    `SELECT role FROM public.palata_users WHERE id = $1 LIMIT 1`,
    [callerId],
  )).rows[0];
  if (callerRow?.role !== "admin") {
    return res.status(403).json({ success: false, error: "FORBIDDEN" });
  }

  console.log("[ADMIN-METRICS] load", { callerId });

  try {
    const [reqRows, matchRows, eventRows] = await Promise.all([
      pool.query(
        `SELECT id, status, expertise_type, expertise_direction_id, created_at, customer_id, region_id
         FROM public.palata_requests`,
      ).then(r => r.rows),
      pool.query(
        `SELECT request_id, expert_id, status FROM public.palata_request_matches`,
      ).then(r => r.rows),
      pool.query(
        `SELECT entity_id, entity_type, new_status, created_at
         FROM public.palata_status_events
         WHERE entity_type = 'request' AND new_status = 'completed'`,
      ).then(r => r.rows),
    ]);

    console.log("[ADMIN-METRICS] success", { callerId, requests: reqRows.length, matches: matchRows.length, events: eventRows.length });
    return res.json({ success: true, requests: reqRows, matches: matchRows, events: eventRows });
  } catch (err) {
    console.error("[ADMIN-METRICS] error", { stack: err.stack });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

app.get("/api/palata/admin/requests/metrics", (req, res) => {
  handleAdminMetrics(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[ADMIN-METRICS] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── GET /api/palata/request-contacts?request_id=<uuid> ───────────────────────
// Auth required. expert_id is resolved from auth/me, never trusted from query params.
async function handleRequestContacts(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }

  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);

  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[REQUEST-CONTACTS] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const expertId  = meBody.user.id; // always from auth/me
  const requestId = typeof req.query?.request_id === "string" ? req.query.request_id.trim() : "";
  if (!requestId) {
    return res.status(400).json({ success: false, error: "MISSING_REQUEST_ID" });
  }

  console.log("[REQUEST-CONTACTS] load", { expertId, requestId });

  try {
    const { rows } = await pool.query(
      `SELECT customer_phone, customer_email
       FROM public.palata_request_contacts
       WHERE request_id = $1 AND expert_id = $2
       LIMIT 1`,
      [requestId, expertId],
    );

    return res.json({ success: true, contact: rows[0] ?? null });
  } catch (err) {
    console.error("[REQUEST-CONTACTS] error", { stack: err.stack });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  }
}

app.get("/api/palata/request-contacts", (req, res) => {
  handleRequestContacts(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[REQUEST-CONTACTS] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── PATCH /api/palata/requests/:requestId — edit request fields ───────────────

async function handlePatchRequest(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }
  const authHeader = req.headers["authorization"] ?? "";
  if (!authHeader.startsWith("Bearer ") || !authHeader.slice(7)) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);
  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text(); try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
  } catch (err) { console.error("[PATCH-REQUEST] auth/me unreachable", { stack: err.stack }); return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" }); }
  const callerId = meBody.user.id;
  const { requestId } = req.params;
  const { title, description, materials_available, expertise_direction_id, region_id, urgency, requires_travel } = req.body ?? {};
  if (!String(title ?? "").trim()) return res.status(400).json({ success: false, error: "VALIDATION_FAILED", message: "title обязателен" });
  console.log("[PATCH-REQUEST] update", { callerId, requestId });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const reqRow = (await client.query("SELECT customer_id FROM public.palata_requests WHERE id = $1 LIMIT 1", [requestId])).rows[0];
    if (!reqRow) { await client.query("ROLLBACK"); return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" }); }
    const callerRow = (await client.query("SELECT role FROM public.palata_users WHERE id = $1 LIMIT 1", [callerId])).rows[0];
    const isAdmin = callerRow?.role === "admin";
    if (reqRow.customer_id !== callerId && !isAdmin) { await client.query("ROLLBACK"); return res.status(403).json({ success: false, error: "FORBIDDEN" }); }
    await client.query(
      `UPDATE public.palata_requests SET title = $2, description = $3, materials_available = $4, expertise_direction_id = $5, region_id = $6, urgency = $7, requires_travel = $8, updated_at = NOW() WHERE id = $1`,
      [requestId, String(title).trim(), String(description ?? "").trim() || null, String(materials_available ?? "").trim() || null, expertise_direction_id || null, region_id || null, urgency ?? "normal", requires_travel ?? false],
    );
    await client.query("COMMIT");
    console.log("[PATCH-REQUEST] success", { callerId, requestId });
    return res.json({ success: true });
  } catch (err) { try { await client.query("ROLLBACK"); } catch {} console.error("[PATCH-REQUEST] tx failed", { stack: err.stack }); return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }); }
  finally { client.release(); }
}
app.patch("/api/palata/requests/:requestId", (req, res) => {
  handlePatchRequest(req, res).catch(err => { if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage }); console.error("[PATCH-REQUEST] unhandled", { stack: err.stack }); res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }); });
});

// ── POST /api/palata/requests/:requestId/customer-complete ────────────────────

async function handleCustomerComplete(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }
  const authHeader = req.headers["authorization"] ?? "";
  if (!authHeader.startsWith("Bearer ") || !authHeader.slice(7)) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);
  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text(); try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
  } catch (err) { console.error("[CUSTOMER-COMPLETE] auth/me unreachable", { stack: err.stack }); return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" }); }
  const callerId = meBody.user.id;
  const { requestId } = req.params;
  console.log("[CUSTOMER-COMPLETE] completing", { callerId, requestId });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const reqRow = (await client.query("SELECT id, status, customer_id FROM public.palata_requests WHERE id = $1 FOR UPDATE", [requestId])).rows[0];
    if (!reqRow) { await client.query("ROLLBACK"); return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" }); }
    if (reqRow.customer_id !== callerId) { await client.query("ROLLBACK"); return res.status(403).json({ success: false, error: "FORBIDDEN" }); }
    // Guard: only complete from in_work; idempotent on already-completed
    {
      const g = guardCustomerComplete(reqRow.status);
      if (g) {
        await client.query("ROLLBACK");
        if (g.idempotent) return res.json({ success: true });
        return res.status(409).json({ success: false, ...g });
      }
    }
    const oldStatus = reqRow.status;
    await client.query("UPDATE public.palata_requests SET status = 'completed', updated_at = NOW() WHERE id = $1", [requestId]);
    await client.query("INSERT INTO public.palata_status_events (entity_type, entity_id, old_status, new_status, actor_id, note) VALUES ('request', $1, $2, 'completed', null, null)", [requestId, oldStatus]);
    await client.query("COMMIT");
    console.log("[CUSTOMER-COMPLETE] success", { callerId, requestId, oldStatus });
    return res.json({ success: true });
  } catch (err) { try { await client.query("ROLLBACK"); } catch {} console.error("[CUSTOMER-COMPLETE] tx failed", { stack: err.stack }); return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }); }
  finally { client.release(); }
}
app.post("/api/palata/requests/:requestId/customer-complete", (req, res) => {
  handleCustomerComplete(req, res).catch(err => { if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage }); console.error("[CUSTOMER-COMPLETE] unhandled", { stack: err.stack }); res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }); });
});

// ── POST /api/palata/requests/:requestId/cancel — customer cancels ─────────────

async function handleCustomerCancel(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }
  const authHeader = req.headers["authorization"] ?? "";
  if (!authHeader.startsWith("Bearer ") || !authHeader.slice(7)) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);
  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text(); try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
  } catch (err) { console.error("[CUSTOMER-CANCEL] auth/me unreachable", { stack: err.stack }); return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" }); }
  const callerId = meBody.user.id;
  const { requestId } = req.params;
  console.log("[CUSTOMER-CANCEL] cancelling", { callerId, requestId });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const reqRow = (await client.query("SELECT id, status, customer_id, title FROM public.palata_requests WHERE id = $1 FOR UPDATE", [requestId])).rows[0];
    if (!reqRow) { await client.query("ROLLBACK"); return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" }); }
    if (reqRow.customer_id !== callerId) { await client.query("ROLLBACK"); return res.status(403).json({ success: false, error: "FORBIDDEN" }); }
    // Guard: block on in_work / completed; idempotent on already-cancelled
    {
      const g = guardCustomerCancel(reqRow.status);
      if (g) {
        await client.query("ROLLBACK");
        if (g.idempotent) return res.json({ success: true });
        return res.status(409).json({ success: false, ...g });
      }
    }
    const oldStatus = reqRow.status;
    const requestTitle = reqRow.title ?? "";
    const shortReqId = `#${requestId.slice(0, 8).toUpperCase()}`;
    await client.query("UPDATE public.palata_requests SET status = 'cancelled', updated_at = NOW() WHERE id = $1", [requestId]);
    // Cast to enum array — prevents "operator does not exist: palata_match_status <> text"
    const terminalStatuses = ["declined", "completed", "withdrawn", "closed_by_other_expert", "customer_declined_start_date"];
    const activeMatchRows = (await client.query(
      "SELECT id, expert_id FROM public.palata_request_matches WHERE request_id = $1 AND status != ALL($2::public.palata_match_status[])",
      [requestId, terminalStatuses],
    )).rows;
    if (activeMatchRows.length > 0) {
      await client.query(
        "UPDATE public.palata_request_matches SET status = 'closed_by_other_expert', decline_reason = 'customer_cancelled' WHERE id = ANY($1::uuid[])",
        [activeMatchRows.map(m => m.id)],
      );
    }
    await client.query("UPDATE public.palata_action_items SET is_resolved = true, status = 'cancelled', resolved_at = NOW() WHERE request_id = $1 AND is_resolved = false", [requestId]);
    const uniqueExpertIds = [...new Set(activeMatchRows.map(m => m.expert_id))];
    for (const expertId of uniqueExpertIds) {
      await client.query(
        `INSERT INTO public.palata_action_items (request_id, expert_id, customer_id, assigned_to_user_id, assigned_role, action_type, title, description, payload, status, is_read, is_resolved)
         VALUES ($1,$2,$3,$2,'expert','customer_cancelled_order','Заказчик отменил заказ',$4,$5,'open',false,false)`,
        [requestId, expertId, callerId, `Заказ «${requestTitle}» (${shortReqId}) был отменён заказчиком.`, JSON.stringify({ requestTitle })],
      );
    }
    await client.query("INSERT INTO public.palata_status_events (entity_type, entity_id, old_status, new_status, actor_id, note) VALUES ('request', $1, $2, 'cancelled', null, null)", [requestId, oldStatus]);
    await client.query("COMMIT");
    console.log("[CUSTOMER-CANCEL] success", { callerId, requestId, oldStatus, affectedExperts: uniqueExpertIds.length });
    return res.json({ success: true });
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("[CUSTOMER-CANCEL] tx failed", {
      step: err._step ?? "unknown",
      code: err.code,
      message: err.message,
      detail: err.detail,
      hint: err.hint,
      table: err.table,
      column: err.column,
      constraint: err.constraint,
      stack: err.stack,
    });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally { client.release(); }
}
app.post("/api/palata/requests/:requestId/cancel", (req, res) => {
  handleCustomerCancel(req, res).catch(err => { if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage }); console.error("[CUSTOMER-CANCEL] unhandled", { stack: err.stack }); res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }); });
});

// ── POST /api/palata/requests/:requestId/can-start — expert proposes start date ─

async function handleExpertCanStart(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }
  const authHeader = req.headers["authorization"] ?? "";
  if (!authHeader.startsWith("Bearer ") || !authHeader.slice(7)) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);
  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text(); try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
  } catch (err) { console.error("[CAN-START] auth/me unreachable", { stack: err.stack }); return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" }); }
  const expertId = meBody.user.id;
  const { requestId } = req.params;
  const { matchId, date, canStartFromFormatted } = req.body ?? {};
  if (!matchId || !date) return res.status(400).json({ success: false, error: "VALIDATION_FAILED", message: "matchId и date обязательны" });
  console.log("[CAN-START] expert proposes date", { expertId, requestId, matchId, date });
  let currentStep = "connect";
  const client = await pool.connect();
  try {
    currentStep = "begin";
    await client.query("BEGIN");

    currentStep = "load_request";
    const reqRow = (await client.query(
      `SELECT id, status, customer_id FROM public.palata_requests WHERE id = $1 FOR UPDATE`,
      [requestId],
    )).rows[0];
    if (!reqRow) { await client.query("ROLLBACK"); return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" }); }
    // Guard: block if request is already active or closed
    {
      const g = guardExpertProposeDate(reqRow.status);
      if (g) {
        await client.query("ROLLBACK");
        return res.status(409).json({ success: false, ...g });
      }
    }

    currentStep = "find_match";
    const matchRow = (await client.query("SELECT id, status FROM public.palata_request_matches WHERE id = $1 AND expert_id = $2 AND request_id = $3 LIMIT 1", [matchId, expertId, requestId])).rows[0];
    if (!matchRow) { await client.query("ROLLBACK"); return res.status(404).json({ success: false, error: "MATCH_NOT_FOUND" }); }

    const oldMatchStatus = matchRow.status;
    const formattedDate = canStartFromFormatted ?? date;

    currentStep = "update_match_can_start_from";
    await client.query("UPDATE public.palata_request_matches SET status = 'can_start_from', can_start_from_date = $2, responded_at = NOW() WHERE id = $1", [matchId, date]);

    currentStep = "insert_status_event";
    await client.query("INSERT INTO public.palata_status_events (entity_type, entity_id, old_status, new_status, actor_id, note) VALUES ('match', $1, $2, 'can_start_from', null, $3)", [matchId, oldMatchStatus, `Может взять с ${formattedDate}`]);

    // Close expert's customer_selected_you action item (before COMMIT)
    currentStep = "close_expert_action_item";
    await client.query(
      `UPDATE public.palata_action_items
         SET is_resolved = true, status = 'resolved', resolved_at = NOW()
       WHERE request_id = $1
         AND expert_id = $2
         AND action_type IN ('customer_selected_you', 'you_are_approved_for_work')
         AND is_resolved = false`,
      [requestId, expertId],
    );

    const custId = reqRow.customer_id;
    if (custId) {
      currentStep = "notify_customer";
      await client.query(
        `INSERT INTO public.palata_action_items (request_id, expert_id, customer_id, assigned_to_user_id, assigned_role, action_type, title, description, payload, status, is_read, is_resolved)
         VALUES ($1,$2,$3,$3,'customer','expert_can_start_from','Эксперт предложил дату начала',$4,$5,'open',false,false)`,
        [requestId, expertId, custId, `Эксперт может начать работу с ${formattedDate}`, JSON.stringify({ request_id: requestId, expert_id: expertId, can_start_from: date })],
      );
    }

    currentStep = "commit";
    await client.query("COMMIT");
    console.log("[CAN-START] success", { expertId, requestId, matchId });
    return res.json({ success: true });
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("[CAN-START] tx failed", {
      step: currentStep,
      errCode: err.code,
      errDetail: err.detail,
      errConstraint: err.constraint,
      message: err.message,
      stack: err.stack,
    });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally { client.release(); }
}
app.post("/api/palata/requests/:requestId/can-start", (req, res) => {
  handleExpertCanStart(req, res).catch(err => { if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage }); console.error("[CAN-START] unhandled", { stack: err.stack }); res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }); });
});

// ── Admin helper ───────────────────────────────────────────────────────────────

async function requireAdminCaller(req, res) {
  const authHeader = req.headers["authorization"] ?? "";
  if (!authHeader.startsWith("Bearer ") || !authHeader.slice(7)) { res.status(401).json({ success: false, error: "MISSING_TOKEN" }); return null; }
  const token = authHeader.slice(7);
  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text(); try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) { res.status(401).json({ success: false, error: "INVALID_TOKEN" }); return null; }
  } catch { res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" }); return null; }
  const callerId = meBody.user.id;
  const callerRow = (await pool.query("SELECT role FROM public.palata_users WHERE id = $1 LIMIT 1", [callerId])).rows[0];
  if (callerRow?.role !== "admin") { res.status(403).json({ success: false, error: "FORBIDDEN" }); return null; }
  return callerId;
}

// ── POST /api/palata/admin/requests/:requestId/status ────────────────────────

async function handleAdminSetStatus(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }
  const callerId = await requireAdminCaller(req, res);
  if (!callerId) return;
  const { requestId } = req.params;
  const { status: newStatus } = req.body ?? {};
  if (!newStatus) return res.status(400).json({ success: false, error: "VALIDATION_FAILED", message: "status обязателен" });
  console.log("[ADMIN-SET-STATUS]", { callerId, requestId, newStatus });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const reqRow = (await client.query("SELECT status FROM public.palata_requests WHERE id = $1 LIMIT 1", [requestId])).rows[0];
    if (!reqRow) { await client.query("ROLLBACK"); return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" }); }
    await client.query("UPDATE public.palata_requests SET status = $2, updated_at = NOW() WHERE id = $1", [requestId, newStatus]);
    await client.query("INSERT INTO public.palata_status_events (entity_type, entity_id, old_status, new_status, actor_id, note) VALUES ('request', $1, $2, $3, null, 'Статус изменён администратором')", [requestId, reqRow.status, newStatus]);
    await client.query("COMMIT");
    console.log("[ADMIN-SET-STATUS] success", { callerId, requestId, old: reqRow.status, new: newStatus });
    return res.json({ success: true });
  } catch (err) { try { await client.query("ROLLBACK"); } catch {} console.error("[ADMIN-SET-STATUS] tx failed", { stack: err.stack }); return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }); }
  finally { client.release(); }
}
app.post("/api/palata/admin/requests/:requestId/status", (req, res) => {
  handleAdminSetStatus(req, res).catch(err => { if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage }); console.error("[ADMIN-SET-STATUS] unhandled", { stack: err.stack }); res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }); });
});

// ── POST /api/palata/admin/requests/:requestId/assign ────────────────────────

async function handleAdminAssignExpert(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }
  const callerId = await requireAdminCaller(req, res);
  if (!callerId) return;
  const { requestId } = req.params;
  const { expertId, expertName } = req.body ?? {};
  if (!expertId) return res.status(400).json({ success: false, error: "VALIDATION_FAILED", message: "expertId обязателен" });
  console.log("[ADMIN-ASSIGN]", { callerId, requestId, expertId });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const reqRow = (await client.query("SELECT status FROM public.palata_requests WHERE id = $1 LIMIT 1", [requestId])).rows[0];
    if (!reqRow) { await client.query("ROLLBACK"); return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" }); }
    await client.query("UPDATE public.palata_requests SET assigned_expert_id = $2, updated_at = NOW() WHERE id = $1", [requestId, expertId]);
    const note = `Назначен эксперт: ${expertName ?? expertId}`;
    await client.query("INSERT INTO public.palata_status_events (entity_type, entity_id, old_status, new_status, actor_id, note) VALUES ('request', $1, $2, $2, null, $3)", [requestId, reqRow.status, note]);
    await client.query("COMMIT");
    console.log("[ADMIN-ASSIGN] success", { callerId, requestId, expertId });
    return res.json({ success: true });
  } catch (err) { try { await client.query("ROLLBACK"); } catch {} console.error("[ADMIN-ASSIGN] tx failed", { stack: err.stack }); return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }); }
  finally { client.release(); }
}
app.post("/api/palata/admin/requests/:requestId/assign", (req, res) => {
  handleAdminAssignExpert(req, res).catch(err => { if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage }); console.error("[ADMIN-ASSIGN] unhandled", { stack: err.stack }); res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }); });
});

// ── POST /api/palata/admin/requests/:requestId/rematch ────────────────────────

async function handleAdminRematch(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }
  const callerId = await requireAdminCaller(req, res);
  if (!callerId) return;
  const { requestId } = req.params;
  console.log("[ADMIN-REMATCH]", { callerId, requestId });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const reqRow = (await client.query("SELECT status, matching_round FROM public.palata_requests WHERE id = $1 LIMIT 1", [requestId])).rows[0];
    if (!reqRow) { await client.query("ROLLBACK"); return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" }); }
    const oldStatus = reqRow.status;
    const newRound = (reqRow.matching_round ?? 0) + 1;
    await client.query("UPDATE public.palata_requests SET status = 'matching', matching_round = $2, updated_at = NOW() WHERE id = $1", [requestId, newRound]);
    await client.query("INSERT INTO public.palata_status_events (entity_type, entity_id, old_status, new_status, actor_id, note) VALUES ('request', $1, $2, 'matching', null, $3)", [requestId, oldStatus, `Возвращён в подбор администратором (раунд ${newRound})`]);
    await client.query("COMMIT");
    console.log("[ADMIN-REMATCH] success", { callerId, requestId, newRound });
    return res.json({ success: true, newRound });
  } catch (err) { try { await client.query("ROLLBACK"); } catch {} console.error("[ADMIN-REMATCH] tx failed", { stack: err.stack }); return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }); }
  finally { client.release(); }
}
app.post("/api/palata/admin/requests/:requestId/rematch", (req, res) => {
  handleAdminRematch(req, res).catch(err => { if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage }); console.error("[ADMIN-REMATCH] unhandled", { stack: err.stack }); res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }); });
});

// ── POST /api/palata/admin/requests/:requestId/comment ───────────────────────

async function handleAdminAddComment(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }
  const callerId = await requireAdminCaller(req, res);
  if (!callerId) return;
  const { requestId } = req.params;
  const { comment, currentStatus } = req.body ?? {};
  if (!String(comment ?? "").trim()) return res.status(400).json({ success: false, error: "VALIDATION_FAILED", message: "comment обязателен" });
  console.log("[ADMIN-COMMENT]", { callerId, requestId });
  try {
    await pool.query(
      "INSERT INTO public.palata_status_events (entity_type, entity_id, old_status, new_status, actor_id, note) VALUES ('request', $1, $2, $2, null, $3)",
      [requestId, currentStatus ?? null, `[Администратор] ${String(comment).trim()}`],
    );
    console.log("[ADMIN-COMMENT] success", { callerId, requestId });
    return res.json({ success: true });
  } catch (err) { console.error("[ADMIN-COMMENT] failed", { stack: err.stack }); return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }); }
}
app.post("/api/palata/admin/requests/:requestId/comment", (req, res) => {
  handleAdminAddComment(req, res).catch(err => { if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage }); console.error("[ADMIN-COMMENT] unhandled", { stack: err.stack }); res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }); });
});

// ── POST /api/palata/admin/requests/:requestId/close ─────────────────────────

async function handleAdminCloseRequest(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }
  const callerId = await requireAdminCaller(req, res);
  if (!callerId) return;
  const { requestId } = req.params;
  console.log("[ADMIN-CLOSE]", { callerId, requestId });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const reqRow = (await client.query("SELECT status FROM public.palata_requests WHERE id = $1 LIMIT 1", [requestId])).rows[0];
    if (!reqRow) { await client.query("ROLLBACK"); return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" }); }
    await client.query("UPDATE public.palata_requests SET status = 'cancelled', updated_at = NOW() WHERE id = $1", [requestId]);
    await client.query("INSERT INTO public.palata_status_events (entity_type, entity_id, old_status, new_status, actor_id, note) VALUES ('request', $1, $2, 'cancelled', null, 'Закрыт администратором')", [requestId, reqRow.status]);
    await client.query("COMMIT");
    console.log("[ADMIN-CLOSE] success", { callerId, requestId });
    return res.json({ success: true });
  } catch (err) { try { await client.query("ROLLBACK"); } catch {} console.error("[ADMIN-CLOSE] tx failed", { stack: err.stack }); return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }); }
  finally { client.release(); }
}
app.post("/api/palata/admin/requests/:requestId/close", (req, res) => {
  handleAdminCloseRequest(req, res).catch(err => { if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage }); console.error("[ADMIN-CLOSE] unhandled", { stack: err.stack }); res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }); });
});

// ── GET /api/palata/action-items/me — active action items for current user ──

async function handleActionItemsMe(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }

  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);

  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[ACTION-ITEMS-ME] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const userId = meBody.user.id;
  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      `SELECT ai.id, ai.request_id, ai.expert_id, ai.customer_id, ai.assigned_to_user_id, ai.assigned_role,
              ai.action_type, ai.title, ai.description, ai.status, ai.is_read, ai.is_resolved,
              ai.created_at, ai.read_at, ai.resolved_at, ai.payload,
              r.title                  AS r_title,
              r.description            AS r_description,
              r.urgency                AS r_urgency,
              r.region_id              AS r_region_id,
              r.expertise_direction_id AS r_expertise_direction_id,
              r.created_at             AS r_request_created_at
       FROM public.palata_action_items ai
       LEFT JOIN public.palata_requests r ON r.id = ai.request_id
       WHERE ai.assigned_to_user_id = $1
         AND ai.status = 'open'
         AND ai.is_resolved = false
       ORDER BY ai.created_at DESC`,
      [userId],
    );
    const items = rows.map(row => {
      const {
        r_title, r_description, r_urgency, r_region_id,
        r_expertise_direction_id, r_request_created_at,
        ...rest
      } = row;
      return {
        ...rest,
        request_summary: row.request_id ? {
          title:                  r_title                  ?? null,
          description:            r_description            ?? null,
          urgency:                r_urgency                ?? null,
          region_id:              r_region_id              ?? null,
          expertise_direction_id: r_expertise_direction_id ?? null,
          created_at:             r_request_created_at     ?? null,
        } : null,
      };
    });
    return res.json({ success: true, items });
  } catch (err) {
    console.error("[ACTION-ITEMS-ME] query failed", { stack: err.stack });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.get("/api/palata/action-items/me", (req, res) => {
  handleActionItemsMe(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[ACTION-ITEMS-ME] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── POST /api/palata/action-items/:id/resolve ────────────────────────────────

async function handleActionItemResolve(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }

  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);

  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[ACTION-ITEMS-RESOLVE] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const userId = meBody.user.id;
  const { id } = req.params;
  const client = await pool.connect();
  try {
    await client.query(
      `UPDATE public.palata_action_items
       SET is_resolved = true, status = 'resolved', resolved_at = NOW()
       WHERE id = $1 AND assigned_to_user_id = $2`,
      [id, userId],
    );
    return res.json({ success: true });
  } catch (err) {
    console.error("[ACTION-ITEMS-RESOLVE] query failed", { stack: err.stack });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.post("/api/palata/action-items/:id/resolve", (req, res) => {
  handleActionItemResolve(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[ACTION-ITEMS-RESOLVE] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── GET /api/palata/action-items/counts — nav badge counts ──

async function handleActionItemsCounts(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }

  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return res.status(401).json({ success: false, error: "MISSING_TOKEN" });
  const token = authHeader.slice(7);

  let meBody;
  try {
    const meRes = await fetchAuthMe(token);
    const meText = await meRes.text();
    try { meBody = JSON.parse(meText); } catch { meBody = null; }
    if (meRes.status !== 200 || !meBody?.success || !meBody.user?.id) {
      return res.status(401).json({ success: false, error: "INVALID_TOKEN" });
    }
  } catch (err) {
    console.error("[ACTION-ITEMS-COUNTS] auth/me unreachable", { stack: err.stack });
    return res.status(502).json({ success: false, error: "AUTH_SERVICE_UNREACHABLE" });
  }

  const userId = meBody.user.id;
  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      `SELECT id, action_type FROM public.palata_action_items
       WHERE assigned_to_user_id = $1 AND status = 'open' AND is_resolved = false
       ORDER BY created_at DESC`,
      [userId],
    );
    const ratingCount = rows.filter(r => r.action_type === "expert_completed_order").length;
    res.json({ success: true, open_count: rows.length, rating_count: ratingCount, items: rows });
  } catch (err) {
    console.error("[ACTION-ITEMS-COUNTS] query failed", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }
}

app.get("/api/palata/action-items/counts", (req, res) => {
  handleActionItemsCounts(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[ACTION-ITEMS-COUNTS] unhandled", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// Shared constants for the two protected endpoints
const MAX_BODY_BYTES = 65_536; // 64 KB
const AI_WINDOW_MS   = 10 * 60 * 1000; // 10 min
const AI_IP_MAX      = 20;
const REQ_WINDOW_MS  = 60 * 60 * 1000; // 60 min
const REQ_USER_MAX   = 5;
const REQ_IP_MAX     = 10;

async function handleAiDetectDirection(req, res) {
  console.log("[AI-PROD] request received");
  console.log("[AI-PROD] knowledge base entries=" + KNOWLEDGE_BASE_ENTRIES);

  // ── Body size guard (64 KB) ───────────────────────────────────────────────
  const clHeader = parseInt(req.headers["content-length"] ?? "0", 10);
  if (clHeader > MAX_BODY_BYTES) {
    return res.status(413).json({ success: false, error: "Размер запроса превышает допустимый." });
  }
  const actualBodyBytes = Buffer.byteLength(JSON.stringify(req.body ?? {}), "utf8");
  if (actualBodyBytes > MAX_BODY_BYTES) {
    return res.status(413).json({ success: false, error: "Размер запроса превышает допустимый." });
  }

  // ── IP rate limit (20 req / 10 min) ──────────────────────────────────────
  // AI detect has no user auth — IP is the only applicable dimension.
  const clientIp = getClientIp(req);
  const ipKey    = "ai-ip:" + clientIp;
  const ipCheck  = checkLimit(ipKey, AI_IP_MAX, AI_WINDOW_MS);
  if (!ipCheck.allowed) {
    logFirstBlock(ipKey, "ai-detect");
    const { body: limitBody, retryAfterSeconds } = makeLimitResponse(ipCheck.retryAfterMs);
    res.set("Retry-After", String(retryAfterSeconds));
    return res.status(429).json(limitBody);
  }

  const body = req.body ?? {};
  const description = (body.description ?? "").trim();

  console.log("[AI-PROD] description length=" + description.length);

  if (!description) {
    console.log("[AI-PROD] returning error code=400");
    res.status(400).json({ error: "Invalid input: description required" });
    return;
  }

  // Resolve the single allowed direction from DB — server controls the list, not the client
  const constructionDir = await getConstructionDirection(pool);
  if (!constructionDir) {
    console.warn("[AI-PROD] construction direction not found in DB");
    res.status(503).json({ error: "Direction configuration unavailable" });
    return;
  }
  const allowedDirections = [{ id: constructionDir.id, name: constructionDir.name }];

  const gatewayToken = process.env["AI_GATEWAY_TOKEN"];
  console.log("[AI-PROD] AI_GATEWAY_TOKEN присутствует=" + (gatewayToken ? "true" : "false"));

  // ── Fallback: AI unavailable → use local markers ──────────────────────────
  if (!gatewayToken) {
    console.log("[AI-PROD] AI Gateway not configured — using local marker fallback");
    const local = checkLocalMarkers(description);
    console.log("[AI-DIRECTION-GUARD]", {
      descriptionLength: description.length,
      detected: local.matched,
      directionName: local.matched ? CONSTRUCTION_DIRECTION_NAME : null,
      directionId: local.matched ? constructionDir.id : null,
      confidence: null,
      matchedMarkers: local.markers,
      matchedKnowledgeScenario: local.scenario,
      stopFactor: local.stopFactorReason,
      allowed: local.matched,
      rejectionCode: local.matched ? null : (local.isStopFactor ? "STOP_FACTOR" : "NO_CONSTRUCTION_MARKERS"),
    });
    if (local.matched) {
      return res.json({
        detected: true,
        direction_id: constructionDir.id,
        direction_name: constructionDir.name,
        confidence: 0.75,
        reason: "Локальный маркер: " + local.scenario,
        matched_markers: local.markers,
      });
    }
    return res.json({
      detected: false,
      direction_id: null,
      direction_name: null,
      confidence: 0,
      reason: local.isStopFactor ? ("Стоп-фактор: " + local.stopFactorReason) : "Нет признаков строительной экспертизы",
      matched_markers: local.markers,
    });
  }

  // ── Primary: AI Gateway (20-second timeout) ───────────────────────────────
  // Palata timeout (20 s) > Gateway's internal Yandex timeout (15 s),
  // so the Gateway's own 503 response arrives before we abort.
  console.log("[AI-PROD] sending request to AI Gateway");
  const aiController = new AbortController();
  const aiTimer = setTimeout(() => aiController.abort(), 20_000);
  let result;
  try {
    result = await detectDirection(description, allowedDirections, gatewayToken, aiController.signal);
  } catch (err) {
    clearTimeout(aiTimer);
    if (err.name === "AbortError") {
      console.warn("[PALATA_UPSTREAM_TIMEOUT] service=ai-gateway");
      return res.status(503).json({ success: false, error: "Сервис временно недоступен. Попробуйте снова через несколько минут." });
    }
    throw err;
  } finally {
    clearTimeout(aiTimer);
  }
  console.log("[AI-PROD] AI Gateway HTTP status=" + result.httpStatus);

  // AI error handling
  if (result.status === "gateway_error" || result.status === "parse_error") {
    // ── Gateway protection (429 / 503) → pass user message through ───────────
    // Only mask technical errors with local fallback; never mask a deliberate
    // rate-limit or concurrency-protection message from the gateway.
    if (result.status === "gateway_error" && (result.httpStatus === 429 || result.httpStatus === 503)) {
      let gatewayMsg = null;
      let retryAfterSeconds = null;
      try {
        const gw = JSON.parse(result.errText ?? "{}");
        if (typeof gw.error === "string") {
          gatewayMsg = gw.error;
          retryAfterSeconds = typeof gw.retry_after_seconds === "number" ? gw.retry_after_seconds : null;
        }
      } catch { /* errText not JSON — fall through to local fallback */ }

      if (gatewayMsg) {
        console.log("[PALATA_RATE_LIMIT] endpoint=ai-detect gateway-protection httpStatus=" + result.httpStatus);
        const respBody = { success: false, error: gatewayMsg };
        if (retryAfterSeconds != null) respBody.retry_after_seconds = retryAfterSeconds;
        if (retryAfterSeconds) res.set("Retry-After", String(retryAfterSeconds));
        return res.status(result.httpStatus).json(respBody);
      }
    }

    // ── Other gateway / parse errors → local marker fallback (existing) ──────
    console.log("[AI-PROD] AI error/parse error — falling back to local markers");
    const local = checkLocalMarkers(description);
    console.log("[AI-DIRECTION-GUARD]", {
      descriptionLength: description.length,
      detected: local.matched,
      directionName: local.matched ? CONSTRUCTION_DIRECTION_NAME : null,
      directionId: local.matched ? constructionDir.id : null,
      confidence: null,
      matchedMarkers: local.markers,
      matchedKnowledgeScenario: local.scenario,
      stopFactor: local.stopFactorReason,
      allowed: local.matched,
      rejectionCode: local.matched ? null : (local.isStopFactor ? "STOP_FACTOR" : "NO_CONSTRUCTION_MARKERS"),
    });
    if (local.matched) {
      return res.json({
        detected: true,
        direction_id: constructionDir.id,
        direction_name: constructionDir.name,
        confidence: 0.75,
        reason: "Локальный маркер (AI недоступен): " + local.scenario,
        matched_markers: local.markers,
      });
    }
    return res.json({
      detected: false,
      direction_id: null,
      direction_name: null,
      confidence: 0,
      reason: local.isStopFactor ? ("Стоп-фактор: " + local.stopFactorReason) : "Нет признаков строительной экспертизы (AI недоступен)",
      matched_markers: local.markers,
    });
  }

  console.log("[AI-PROD] selected direction=\"" + (result.aiSelectedName ?? "null") + "\"");

  // ── Deterministic post-validation ─────────────────────────────────────────
  // result.status is "detected" | "not_detected" | "no_match"
  const aiAllowed =
    result.status === "detected" &&
    result.direction_name?.trim().toLowerCase() === CONSTRUCTION_DIRECTION_NAME.trim().toLowerCase() &&
    result.confidence >= CONFIDENCE_THRESHOLD &&
    (result.matched_markers ?? []).length > 0;

  console.log("[AI-DIRECTION-GUARD]", {
    descriptionLength: description.length,
    detected: aiAllowed,
    directionName: aiAllowed ? result.direction_name : null,
    directionId: aiAllowed ? result.direction_id : null,
    confidence: result.confidence ?? 0,
    matchedMarkers: result.matched_markers ?? [],
    matchedKnowledgeScenario: null,
    stopFactor: null,
    allowed: aiAllowed,
    rejectionCode: aiAllowed ? null : "AI_NOT_DETECTED",
  });

  if (!aiAllowed) {
    return res.json({
      detected: false,
      direction_id: null,
      direction_name: null,
      confidence: result.confidence ?? 0,
      reason: result.reason ?? "Не определено",
      matched_markers: result.matched_markers ?? [],
    });
  }

  return res.json({
    detected: true,
    direction_id: result.direction_id,
    direction_name: result.direction_name,
    confidence: result.confidence,
    reason: result.reason,
    matched_markers: result.matched_markers,
  });
}

app.post("/api/ai-detect-direction", (req, res) => {
  handleAiDetectDirection(req, res).catch(err => {
    console.log("[AI-PROD] exception message=" + err.message);
    console.log("[AI-PROD] exception stack=" + err.stack);
    res.status(500).json({ error: "Internal error" });
  });
});

// ── POST /api/palata/admin/users/:userId/delete ───────────────────────────────
// Admin-only. Anonymizes / deletes personal data for a given user (GDPR / 152-ФЗ).
// Body: { dry_run: boolean }
//   dry_run=true  → returns what would be affected; NO changes made.
//   dry_run=false → performs anonymization + deletes Object Storage files.
//
// S3 semantics (expert role):
//   - If S3 credentials are configured: physical files are deleted BEFORE DB changes.
//     If any file deletion fails the operation is aborted with 500; no DB rows are changed.
//   - If S3 credentials are NOT configured: DB anonymization proceeds normally and the
//     response clearly lists files that require manual deletion from Selectel console.
//
// Audit log table (palata_admin_audit_log) is created on first call if missing.
// See artifacts/palata/migrations/0002_admin_audit_log.sql.

async function handleAdminDeleteUser(req, res) {
  if (!pool) { res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" }); return; }

  // ── 1. Auth: admin only ────────────────────────────────────────────────────
  const admin = await requireAdmin(req);
  if (!admin.ok) {
    return res.status(admin.status).json({ success: false, error: admin.error });
  }
  const adminId = admin.userId;

  // ── 2. Validate params ─────────────────────────────────────────────────────
  const { userId } = req.params;
  if (!isValidUuid(userId)) {
    return res.status(400).json({ success: false, error: "INVALID_USER_ID", message: "userId must be a valid UUID" });
  }
  const dryRun = req.body?.dry_run !== false; // default safe: dry_run=true

  console.log("[ADMIN-DELETE-USER]", { adminId, targetUserId: userId, dryRun });

  // ── 3. Resolve user and role ───────────────────────────────────────────────
  const userRow = (await pool.query(
    `SELECT id, role, is_active FROM public.palata_users WHERE id = $1 LIMIT 1`,
    [userId],
  )).rows[0];

  if (!userRow) {
    return res.status(404).json({ success: false, error: "USER_NOT_FOUND" });
  }

  const role = userRow.role; // "customer" | "expert" | "admin"

  if (role === "admin") {
    return res.status(422).json({
      success: false,
      error: "CANNOT_DELETE_ADMIN",
      message: "Удаление данных администратора не разрешено через этот endpoint",
    });
  }

  // ── 4. Collect summary (always — for dry_run response and live audit) ──────
  const summary = await collectUserDataSummary(pool, userId, role);
  if (dryRun && process.env.PALATA_PILOT === "1") Object.assign(summary, await pilotPrivacy(pool, userId));

  if (dryRun) {
    console.log("[ADMIN-DELETE-USER] dry_run complete", { userId, role });
    return res.json({ success: true, dry_run: true, user_id: userId, role, summary });
  }

  // ── 5. Perform anonymization in transaction ───────────────────────────────
  const fileResults = [];
  const client = await pool.connect();
  let anonymizedCounts;

  try {
    await client.query("BEGIN");
    if (role === "customer") {
      anonymizedCounts = await anonymizeCustomer(client, userId);
    } else {
      anonymizedCounts = await anonymizeExpert(client, userId);
    }
    if (process.env.PALATA_PILOT === "1") Object.assign(anonymizedCounts, await pilotPrivacy(client, userId, false));
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("[ADMIN-DELETE-USER] transaction failed", { stack: err.stack });
    return res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  } finally {
    client.release();
  }

  // ── 7. Audit log + response ────────────────────────────────────────────────
  await _writeAuditLog(pool, adminId, userId, role, dryRun, anonymizedCounts, fileResults);
  return _buildSuccessResponse(res, userId, role, anonymizedCounts, fileResults);
}


// ── Audit log + response helpers ──────────────────────────────────────────────

async function _writeAuditLog(pool, adminId, targetUserId, role, dryRun, counts, fileResults) {
  const filesDeleted    = fileResults.filter(f => f.deleted).length;
  const filesNotDeleted = fileResults.filter(f => !f.deleted).map(f => ({
    path:   f.bucketPath,
    reason: f.reason ?? "UNKNOWN",
  }));

  const details = {
    role,
    dry_run: dryRun,
    tables_affected: counts,
    files_deleted:     filesDeleted,
    files_not_deleted: filesNotDeleted,
    ...(filesNotDeleted.length > 0 && {
      note: "Некоторые файлы не удалены физически. Удалите их вручную из Selectel Object Storage.",
    }),
  };

  try {
    // Ensure the audit log table exists (idempotent)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS public.palata_admin_audit_log (
        id             UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        action         VARCHAR(100) NOT NULL,
        initiated_by   UUID         NOT NULL,
        target_user_id UUID,
        details        JSONB        NOT NULL DEFAULT '{}',
        created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
      )
    `);

    await pool.query(
      `INSERT INTO public.palata_admin_audit_log
         (action, initiated_by, target_user_id, details)
       VALUES ($1, $2, $3, $4)`,
      ["anonymize_user", adminId, targetUserId, JSON.stringify(details)],
    );
  } catch (auditErr) {
    // Never let audit failure break the main operation
    console.error("[ADMIN-DELETE-USER] audit log write failed", { stack: auditErr.stack });
  }
}

function _buildSuccessResponse(res, userId, role, counts, fileResults) {
  const filesDeleted    = fileResults.filter(f => f.deleted).length;
  const filesNotDeleted = fileResults.filter(f => !f.deleted);

  return res.json({
    success: true,
    dry_run: false,
    user_id: userId,
    role,
    tables_affected: counts,
    files: {
      deleted:     filesDeleted,
      not_deleted: filesNotDeleted.map(f => ({
        path:   f.bucketPath,
        reason: f.reason,
        ...(f.detail && { detail: f.detail }),
      })),
      ...(filesNotDeleted.length > 0 && {
        note: "Не удалось удалить физические файлы. Удалите их вручную из Selectel Object Storage.",
      }),
    },
  });
}

app.post("/api/palata/admin/users/:userId/delete", (req, res) => {
  handleAdminDeleteUser(req, res).catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[ADMIN-DELETE-USER] unhandled error", { stack: err.stack });
    res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
  });
});

// ── POST /api/palata/match/trigger-all ───────────────────────────────────────
// Triggers matching for all requests in 'matching' status.
// Exactly replicates the logic from api-server/src/lib/matcher.ts (runAllPendingMatching +
// runMatchingForRequest) so there is one consistent matching implementation used by both
// the scheduler (api-server) and on-demand triggers (this endpoint).
// Auth: requires any valid session (non-critical trigger; scheduler also runs it periodically).
app.post("/api/palata/match/trigger-all", (req, res) => {
  (async () => {
    const auth = await requireAuth(req);
    if (!auth.ok) return res.status(auth.status).json({ success: false, error: auth.error });
    if (!pool) return res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" });

    const ordersRes = await pool.query(
      `SELECT id, expertise_direction_id, region_id, requires_travel, customer_id
         FROM public.palata_requests WHERE status = 'matching'`,
    );
    if (ordersRes.rowCount === 0) return res.json({ success: true, processed: 0, matched: 0 });

    // Scoring mirror of api-server/src/lib/matcher.ts::scoreExpert
    function scoreExpert(e) {
      const rating = e.avg_customer_rating ?? 0;
      let score = rating * 10;
      if (e.palata_registry_verified) score += 2;
      if (e.centrsudexpert_verified)  score += 2;
      score += Math.min(e.completed_orders_count, 10) * 0.1;
      if (e.decline_rate != null) score -= e.decline_rate * 5;
      return Math.round(score * 100) / 100;
    }

    let processed = 0;
    let matched = 0;
    const today = new Date().toISOString().slice(0, 10);

    for (const order of ordersRes.rows) {
      try {
        if (!order.expertise_direction_id) continue;
        if (order.requires_travel && !order.region_id) continue;

        // Previous matches — used to exclude declined/active experts and compute round
        const prevRes = await pool.query(
          `SELECT expert_id, status, matching_round FROM public.palata_request_matches WHERE request_id = $1`,
          [order.id],
        );
        const prevMatches = prevRes.rows;
        const declinedIds = new Set(
          prevMatches.filter(m => ["declined", "withdrawn"].includes(m.status)).map(m => m.expert_id),
        );
        const activeIds = new Set(
          prevMatches.filter(m => !["declined", "withdrawn", "closed_by_other_expert"].includes(m.status)).map(m => m.expert_id),
        );

        // Step 1: Experts with a valid certificate in the required direction
        const certRes = await pool.query(
          `SELECT expert_id FROM public.palata_expert_certificates
            WHERE status = 'verified' AND cert_valid_to >= $1
              AND cert_direction_ids @> ARRAY[$2]::uuid[]`,
          [today, order.expertise_direction_id],
        );
        const qualifiedIds = certRes.rows
          .map(r => r.expert_id)
          .filter(id => !declinedIds.has(id) && !activeIds.has(id));

        if (qualifiedIds.length === 0) continue;

        // Step 2: Expert profile data for scoring
        const expertRes = await pool.query(
          `SELECT user_id, business_trip_ready, avg_customer_rating, completed_orders_count,
                  decline_rate, palata_registry_verified, centrsudexpert_verified
             FROM public.palata_expert_profiles
            WHERE accepts_requests = true AND user_id = ANY($1)`,
          [qualifiedIds],
        );
        const experts = expertRes.rows;
        if (experts.length === 0) continue;

        // Step 3: Region eligibility for non-trip-ready experts (mirrors API-server logic)
        const expertRegionMap = new Map();
        if (order.requires_travel) {
          const nonTripReadyIds = experts.filter(e => !e.business_trip_ready).map(e => e.user_id);
          if (nonTripReadyIds.length > 0) {
            const regRes = await pool.query(
              `SELECT expert_id, region_id FROM public.palata_expert_regions WHERE expert_id = ANY($1)`,
              [nonTripReadyIds],
            );
            for (const row of regRes.rows) {
              if (!expertRegionMap.has(row.expert_id)) expertRegionMap.set(row.expert_id, new Set());
              expertRegionMap.get(row.expert_id).add(row.region_id);
            }
          }
        }

        // Step 4: Filter, score, and select top 5 (matching API-server slice(0,5))
        const candidates = [];
        for (const e of experts) {
          if (order.requires_travel && !e.business_trip_ready) {
            const eRegs = expertRegionMap.get(e.user_id) ?? new Set();
            if (order.region_id && !eRegs.has(order.region_id)) continue;
          }
          candidates.push({ expertId: e.user_id, score: scoreExpert(e) });
        }
        if (candidates.length === 0) continue;

        candidates.sort((a, b) => b.score - a.score);
        const selected = candidates.slice(0, 5);

        const rounds = prevMatches.map(m => m.matching_round).filter(n => n != null);
        const nextRound = rounds.length > 0 ? Math.max(...rounds) + 1 : 1;

        // Step 5: Insert matches (same schema as API-server: request_id, expert_id, matching_round, status)
        const insertValues = selected.map((_, i) => {
          const base = i * 4;
          return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4})`;
        }).join(", ");
        const insertParams = selected.flatMap(s => [order.id, s.expertId, nextRound, "proposed"]);

        try {
          await pool.query(
            `INSERT INTO public.palata_request_matches
               (request_id, expert_id, matching_round, status)
             VALUES ${insertValues}`,
            insertParams,
          );
        } catch (insertErr) {
          console.warn("[MATCH-TRIGGER-ALL] match insert failed", { requestId: order.id, error: insertErr.message });
          continue;
        }

        // Step 6: Transition request status (mirrors API-server)
        await pool.query(
          `UPDATE public.palata_requests SET status = $1, matching_round = $2 WHERE id = $3`,
          ["expert_selection", nextRound, order.id],
        );

        // Step 7: Status event (mirrors API-server)
        await pool.query(
          `INSERT INTO public.palata_status_events
             (entity_type, entity_id, old_status, new_status, actor_id, note)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          ["request", order.id, "matching", "expert_selection", null,
           `Автоподбор (триггер) раунд ${nextRound}: ${selected.length} эксперт(ов) предложено`],
        );

        // Step 8: Action item for customer (mirrors API-server)
        if (order.customer_id) {
          const n = selected.length;
          const suffix = n === 1 ? "" : n < 5 ? "а" : "ов";
          await pool.query(
            `INSERT INTO public.palata_action_items
               (request_id, expert_id, customer_id, assigned_to_user_id, assigned_role,
                action_type, status, is_resolved, title, description, payload)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
              order.id, null, order.customer_id, order.customer_id, "customer",
              "experts_matched", "open", false,
              "Подобраны эксперты для вашего заказа",
              `Система подобрала ${n} эксперт${suffix}. Ознакомьтесь с профилями и выберите подходящего специалиста.`,
              JSON.stringify({ request_id: order.id, matched_experts_count: n, expert_ids: selected.map(s => s.expertId), round: nextRound }),
            ],
          );
        }

        matched += selected.length;
        processed++;
      } catch (e) {
        console.warn("[MATCH-TRIGGER-ALL] failed for request", { requestId: order.id, error: e.message });
      }
    }

    console.log("[MATCH-TRIGGER-ALL] done", { processed, matched, triggeredBy: auth.userId });
    res.json({ success: true, processed, matched });
  })().catch(err => res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }));
});

// ── GET /api/palata/admin/users — list users with optional role filter ─────────
app.get("/api/palata/admin/users", (req, res) => {
  (async () => {
    const admin = await requireAdmin(req);
    if (!admin.ok) return res.status(admin.status).json({ success: false, error: admin.error });
    if (!pool) return res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" });

    const { role, order } = req.query;
    const conditions = [];
    const params = [];
    let idx = 1;
    if (role) { conditions.push(`role = $${idx}`); params.push(role); idx++; }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const orderBy = order === "full_name" ? "ORDER BY full_name ASC NULLS LAST" : "ORDER BY created_at DESC";

    const client = await pool.connect();
    try {
      const { rows } = await client.query(
        `SELECT id, email, full_name, phone, role, is_active, created_at FROM public.palata_users ${where} ${orderBy}`,
        params,
      );
      res.json({ success: true, rows });
    } catch (err) {
      console.error("[ADMIN/USERS] list failed", { stack: err.stack });
      res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
    } finally { client.release(); }
  })().catch(err => res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }));
});

// ── Helper: require any authenticated user ────────────────────────────────────
async function requireAuth(req) {
  const authHeader = req.headers["authorization"] ?? "";
  const hasToken = authHeader.startsWith("Bearer ") && authHeader.slice(7).length > 0;
  if (!hasToken) return { ok: false, status: 401, error: "MISSING_TOKEN" };
  const token = authHeader.slice(7);
  let meBody; let meStatus;
  try {
    const meRes = await fetchAuthMe(token);
    meStatus = meRes.status;
    try { meBody = await meRes.json(); } catch { meBody = null; }
  } catch {
    return { ok: false, status: 502, error: "AUTH_SERVICE_UNREACHABLE" };
  }
  if (meStatus !== 200 || !meBody?.success || !meBody.user?.id) {
    return { ok: false, status: 401, error: "INVALID_TOKEN" };
  }
  if (!pool) return { ok: false, status: 503, error: "DATABASE_NOT_CONFIGURED" };
  const userRes = await pool.query(
    `SELECT id, role, is_active FROM public.palata_users WHERE id = $1 AND is_active = true LIMIT 1`,
    [meBody.user.id],
  );
  const row = userRes.rows[0];
  if (!row) return { ok: false, status: 403, error: "FORBIDDEN" };
  return { ok: true, userId: row.id, role: row.role };
}

// ── GET /api/palata/admin/action-items ────────────────────────────────────────
app.get("/api/palata/admin/action-items", (req, res) => {
  (async () => {
    const admin = await requireAdmin(req);
    if (!admin.ok) return res.status(admin.status).json({ success: false, error: admin.error });

    const { status, assigned_role, action_type, request_id, limit = "200" } = req.query;
    const conditions = [];
    const params = [];
    let idx = 1;
    if (status)        { conditions.push(`status = $${idx}`);          params.push(status);        idx++; }
    if (assigned_role) { conditions.push(`assigned_role = $${idx}`);   params.push(assigned_role); idx++; }
    if (action_type)   { conditions.push(`action_type = $${idx}`);     params.push(action_type);   idx++; }
    if (request_id)    { conditions.push(`request_id::text ILIKE $${idx}`); params.push(String(request_id) + "%"); idx++; }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const limitVal = Math.min(Math.max(1, parseInt(String(limit), 10) || 200), 1000);

    const countSql = `SELECT COUNT(*) AS total FROM public.palata_action_items ${where}`;
    const rowsSql  = `SELECT id, request_id, assigned_to_user_id, assigned_role, action_type, title,
                             status, is_read, is_resolved, created_at, resolved_at
                      FROM public.palata_action_items ${where}
                      ORDER BY created_at DESC
                      LIMIT ${limitVal}`;
    const client = await pool.connect();
    try {
      const [countRes, rowsRes] = await Promise.all([
        client.query(countSql, params),
        client.query(rowsSql, params),
      ]);
      res.json({ success: true, count: parseInt(countRes.rows[0].total, 10), rows: rowsRes.rows });
    } catch (err) {
      console.error("[ADMIN/ACTION-ITEMS] query failed", { stack: err.stack });
      res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
    } finally { client.release(); }
  })().catch(err => res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }));
});

// ── GET /api/palata/admin/status-events ───────────────────────────────────────
app.get("/api/palata/admin/status-events", (req, res) => {
  (async () => {
    const admin = await requireAdmin(req);
    if (!admin.ok) return res.status(admin.status).json({ success: false, error: admin.error });

    const { new_status, entity_id, date_from, date_to, limit = "300" } = req.query;
    const conditions = [];
    const params = [];
    let idx = 1;
    if (new_status) { conditions.push(`new_status = $${idx}`);              params.push(new_status); idx++; }
    if (entity_id)  { conditions.push(`entity_id::text ILIKE $${idx}`);     params.push(String(entity_id) + "%"); idx++; }
    if (date_from)  { conditions.push(`created_at >= $${idx}`);             params.push(new Date(String(date_from)).toISOString()); idx++; }
    if (date_to)    { conditions.push(`created_at <= $${idx}`);             params.push(new Date(String(date_to) + "T23:59:59").toISOString()); idx++; }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const limitVal = Math.min(Math.max(1, parseInt(String(limit), 10) || 300), 1000);

    const countSql = `SELECT COUNT(*) AS total FROM public.palata_status_events ${where}`;
    const rowsSql  = `SELECT id, entity_type, entity_id, old_status, new_status, actor_id, note, created_at
                      FROM public.palata_status_events ${where}
                      ORDER BY created_at DESC
                      LIMIT ${limitVal}`;
    const client = await pool.connect();
    try {
      const [countRes, rowsRes] = await Promise.all([
        client.query(countSql, params),
        client.query(rowsSql, params),
      ]);
      res.json({ success: true, count: parseInt(countRes.rows[0].total, 10), rows: rowsRes.rows });
    } catch (err) {
      console.error("[ADMIN/STATUS-EVENTS] query failed", { stack: err.stack });
      res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
    } finally { client.release(); }
  })().catch(err => res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }));
});

// ── POST /api/palata/action-items — create an action item ─────────────────────
// Auth: admin can create for any user/request. Customer/expert can only create
// items for requests where they are the customer or a matched expert.
app.post("/api/palata/action-items", (req, res) => {
  (async () => {
    const auth = await requireAuth(req);
    if (!auth.ok) return res.status(auth.status).json({ success: false, error: auth.error });

    const {
      request_id = null, expert_id = null, customer_id = null,
      assigned_to_user_id, assigned_role, action_type, title, description, payload = null,
    } = req.body ?? {};

    if (!assigned_to_user_id || !assigned_role || !action_type || !title || !description) {
      return res.status(400).json({ success: false, error: "MISSING_REQUIRED_FIELDS" });
    }
    if (!pool) return res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" });

    // Non-admin callers must have a stake in the request
    if (auth.role !== "admin" && request_id) {
      const reqRow = await pool.query(
        `SELECT customer_id FROM public.palata_requests WHERE id = $1 LIMIT 1`,
        [request_id],
      );
      if (reqRow.rows.length === 0) return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" });
      const isCustomer = reqRow.rows[0].customer_id === auth.userId;
      if (!isCustomer) {
        const matchRow = await pool.query(
          `SELECT 1 FROM public.palata_request_matches WHERE request_id = $1 AND expert_id = $2 LIMIT 1`,
          [request_id, auth.userId],
        );
        if (matchRow.rows.length === 0) {
          return res.status(403).json({ success: false, error: "FORBIDDEN", message: "Недостаточно прав для создания задания по этой заявке" });
        }
      }
    }

    const client = await pool.connect();
    try {
      const { rows } = await client.query(
        `INSERT INTO public.palata_action_items
           (request_id, expert_id, customer_id, assigned_to_user_id, assigned_role,
            action_type, status, is_read, is_resolved, title, description, payload)
         VALUES ($1, $2, $3, $4, $5, $6, 'open', false, false, $7, $8, $9)
         RETURNING id`,
        [request_id, expert_id, customer_id, assigned_to_user_id, assigned_role,
         action_type, title, description, payload ? JSON.stringify(payload) : null],
      );
      res.json({ success: true, id: rows[0]?.id });
    } catch (err) {
      console.error("[ACTION-ITEMS] insert failed", { stack: err.stack });
      res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
    } finally { client.release(); }
  })().catch(err => res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }));
});

// ── POST /api/palata/action-items/cancel-by-request ───────────────────────────
// Auth: admin can cancel for any request. Customer/expert can only cancel
// items for requests where they are the customer or a matched expert.
app.post("/api/palata/action-items/cancel-by-request", (req, res) => {
  (async () => {
    const auth = await requireAuth(req);
    if (!auth.ok) return res.status(auth.status).json({ success: false, error: auth.error });

    const { request_id, except_id = null } = req.body ?? {};
    if (!request_id) return res.status(400).json({ success: false, error: "MISSING_REQUEST_ID" });
    if (!pool) return res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" });

    // Non-admin callers must have a stake in the request
    if (auth.role !== "admin") {
      const reqRow = await pool.query(
        `SELECT customer_id FROM public.palata_requests WHERE id = $1 LIMIT 1`,
        [request_id],
      );
      if (reqRow.rows.length === 0) return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" });
      const isCustomer = reqRow.rows[0].customer_id === auth.userId;
      if (!isCustomer) {
        const matchRow = await pool.query(
          `SELECT 1 FROM public.palata_request_matches WHERE request_id = $1 AND expert_id = $2 LIMIT 1`,
          [request_id, auth.userId],
        );
        if (matchRow.rows.length === 0) {
          return res.status(403).json({ success: false, error: "FORBIDDEN" });
        }
      }
    }

    const client = await pool.connect();
    try {
      let sql = `UPDATE public.palata_action_items
                 SET is_resolved = true, status = 'cancelled', resolved_at = now()
                 WHERE request_id = $1 AND is_resolved = false`;
      const params = [request_id];
      if (except_id) { sql += ` AND id != $2`; params.push(except_id); }
      await client.query(sql, params);
      res.json({ success: true });
    } catch (err) {
      console.error("[ACTION-ITEMS] cancel-by-request failed", { stack: err.stack });
      res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
    } finally { client.release(); }
  })().catch(err => res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }));
});

// ── POST /api/palata/status-events — log a status transition ──────────────────
// Auth: actor_id is always derived from the authenticated user — never from the
// request body — to prevent forging audit events on behalf of other users.
// Non-admin callers must have a stake in the entity (customer or expert on the request).
app.post("/api/palata/status-events", (req, res) => {
  (async () => {
    const auth = await requireAuth(req);
    if (!auth.ok) return res.status(auth.status).json({ success: false, error: auth.error });

    const { entity_type, entity_id, old_status = null, new_status, note = null } = req.body ?? {};
    // actor_id is always the authenticated user — client-supplied value is ignored
    const actor_id = auth.userId;
    if (!entity_type || !entity_id || !new_status) {
      return res.status(400).json({ success: false, error: "MISSING_REQUIRED_FIELDS" });
    }
    if (!pool) return res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" });

    // Non-admin callers must have a stake in the request they're logging events for
    if (auth.role !== "admin" && entity_type === "request") {
      const reqRow = await pool.query(
        `SELECT customer_id FROM public.palata_requests WHERE id = $1 LIMIT 1`,
        [entity_id],
      );
      if (reqRow.rows.length === 0) return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" });
      const isCustomer = reqRow.rows[0].customer_id === auth.userId;
      if (!isCustomer) {
        const matchRow = await pool.query(
          `SELECT 1 FROM public.palata_request_matches WHERE request_id = $1 AND expert_id = $2 LIMIT 1`,
          [entity_id, auth.userId],
        );
        if (matchRow.rows.length === 0) {
          return res.status(403).json({ success: false, error: "FORBIDDEN" });
        }
      }
    }

    const client = await pool.connect();
    try {
      const { rows } = await client.query(
        `INSERT INTO public.palata_status_events
           (entity_type, entity_id, old_status, new_status, actor_id, note)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [entity_type, entity_id, old_status, new_status, actor_id, note],
      );
      res.json({ success: true, id: rows[0]?.id });
    } catch (err) {
      console.error("[STATUS-EVENTS] insert failed", { stack: err.stack });
      res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
    } finally { client.release(); }
  })().catch(err => res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }));
});

// ── GET /api/palata/requests/:requestId/matched-experts ───────────────────────
// Returns user info for experts with proposed matches on a request.
// Accessible to the request's customer, admins, or matched experts.
app.get("/api/palata/requests/:requestId/matched-experts", (req, res) => {
  (async () => {
    const auth = await requireAuth(req);
    if (!auth.ok) return res.status(auth.status).json({ success: false, error: auth.error });
    if (!pool) return res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" });

    const { requestId } = req.params;
    const client = await pool.connect();
    try {
      // Access check: customer, admin, or matched expert
      const reqRow = (await client.query(
        `SELECT customer_id FROM public.palata_requests WHERE id = $1 LIMIT 1`, [requestId],
      )).rows[0];
      if (!reqRow) return res.status(404).json({ success: false, error: "REQUEST_NOT_FOUND" });

      const isAdmin    = auth.role === "admin";
      const isCustomer = reqRow.customer_id === auth.userId;
      if (!isAdmin && !isCustomer) {
        const matchCheck = (await client.query(
          `SELECT 1 FROM public.palata_request_matches WHERE request_id = $1 AND expert_id = $2 LIMIT 1`,
          [requestId, auth.userId],
        )).rows.length > 0;
        if (!matchCheck) return res.status(403).json({ success: false, error: "FORBIDDEN" });
      }

      const expertIds = (await client.query(
        `SELECT expert_id FROM public.palata_request_matches WHERE request_id = $1 AND status = 'proposed'`,
        [requestId],
      )).rows.map(r => r.expert_id);

      if (expertIds.length === 0) return res.json({ success: true, rows: [] });

      const usersRes = await client.query(
        `SELECT id, email, full_name FROM public.palata_users WHERE id = ANY($1)`,
        [expertIds],
      );
      res.json({ success: true, rows: usersRes.rows });
    } catch (err) {
      console.error("[MATCHED-EXPERTS] query failed", { stack: err.stack });
      res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
    } finally { client.release(); }
  })().catch(err => res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }));
});

// ── GET /api/palata/action-items/open-by-request ─────────────────────────────
// Returns open action items for the current user scoped to a specific request.
app.get("/api/palata/action-items/open-by-request", (req, res) => {
  (async () => {
    const auth = await requireAuth(req);
    if (!auth.ok) return res.status(auth.status).json({ success: false, error: auth.error });
    if (!pool) return res.status(503).json({ success: false, error: "DATABASE_NOT_CONFIGURED" });

    const { request_id } = req.query;
    if (!request_id) return res.status(400).json({ success: false, error: "MISSING_REQUEST_ID" });

    const client = await pool.connect();
    try {
      const { rows } = await client.query(
        `SELECT * FROM public.palata_action_items
          WHERE assigned_to_user_id = $1 AND request_id = $2 AND is_resolved = false`,
        [auth.userId, request_id],
      );
      res.json({ success: true, items: rows });
    } catch (err) {
      console.error("[ACTION-ITEMS/OPEN-BY-REQUEST] query failed", { stack: err.stack });
      res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." });
    } finally { client.release(); }
  })().catch(err => res.status(500).json({ success: false, error: "Не удалось выполнить операцию. Попробуйте позже." }));
});

// ── POST /api/palata/notify ────────────────────────────────────────────────────
// Secure notification endpoint.
//
// Security model:
//   - Requires Bearer auth (Auth Service + palata_users membership check).
//   - Accepts only {type, requestId, canStartFrom?} from the browser.
//   - Frontend cannot choose recipient, email, subject, or HTML.
//   - Validates event_type, checks request ownership/role before responding.
//   - Builds all recipient data server-side from PostgreSQL.
//   - All auth/validation/ownership checks complete BEFORE the 202 response.
//   - Forward to api-server is fire-and-forget after the response.

const NOTIFY_VALID_TYPES = new Set([
  "request_created", "expert_matched",
  "contacts_opened_customer", "contacts_opened_expert",
  "expert_can_take", "request_in_progress",
  "request_completed", "request_cancelled",
  "expert_proposed", "taken_by_other",
]);

app.post("/api/palata/notify", (req, res) => {
  (async () => {
    // ── 1. Bearer auth ──────────────────────────────────────────────────────────
    const authHeader = req.headers.authorization ?? "";
    if (!authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ success: false, error: "Необходима авторизация." });
    }
    const token = authHeader.slice(7);

    let authUser;
    try {
      const meRes = await fetchAuthMe(token);
      if (meRes.status !== 200) {
        return res.status(401).json({ success: false, error: "Необходима авторизация." });
      }
      const meBody = await meRes.json().catch(() => null);
      if (!meBody?.user?.id) {
        return res.status(401).json({ success: false, error: "Необходима авторизация." });
      }
      if (!pool) {
        return res.status(503).json({ success: false, error: "Сервис временно недоступен. Мы уже работаем над исправлением." });
      }
      const userResult = await pool.query(
        "SELECT id, email, full_name, role FROM public.palata_users WHERE id = $1 AND is_active = true LIMIT 1",
        [meBody.user.id],
      );
      if (!userResult.rows[0]) {
        return res.status(401).json({ success: false, error: "Необходима авторизация." });
      }
      authUser = userResult.rows[0];
    } catch {
      return res.status(503).json({ success: false, error: "Сервис временно недоступен. Мы уже работаем над исправлением." });
    }

    // ── 2. Parse + validate body ────────────────────────────────────────────────
    const rawBody = req.body;
    // Accept single object only; ignore array convention of old API
    const item = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
      ? rawBody
      : (Array.isArray(rawBody) ? rawBody[0] : null);

    const { type, requestId, canStartFrom } = item ?? {};

    if (!type || !NOTIFY_VALID_TYPES.has(type)) {
      return res.status(400).json({ success: false, error: "Недопустимый тип уведомления." });
    }
    if (typeof requestId !== "string" || !requestId) {
      return res.status(400).json({ success: false, error: "Недопустимый тип уведомления." });
    }

    // ── 3. Fetch request from DB ────────────────────────────────────────────────
    let reqData;
    try {
      const rr = await pool.query(
        `SELECT r.id, r.customer_id, r.customer_email, r.assigned_expert_id,
                r.title, r.status,
                reg.name  AS region_name,
                ed.name   AS direction_name
         FROM   public.palata_requests r
         LEFT JOIN public.palata_regions             reg ON reg.id = r.region_id
         LEFT JOIN public.palata_expertise_directions ed  ON ed.id  = r.expertise_direction_id
         WHERE  r.id = $1 LIMIT 1`,
        [requestId],
      );
      reqData = rr.rows[0];
    } catch {
      return res.status(503).json({ success: false, error: "Сервис временно недоступен. Мы уже работаем над исправлением." });
    }

    // 403 (not 404) — do not reveal whether request exists to an unauthorised caller
    if (!reqData) {
      return res.status(403).json({ success: false, error: "Доступ запрещён." });
    }

    const uid      = authUser.id;
    const userRole = authUser.role;
    const isCustomer = reqData.customer_id === uid;
    const isAdmin    = userRole === "admin";

    // Check whether the authenticated expert has any match on this request
    let hasMatch = false;
    if (userRole === "expert") {
      try {
        const mr = await pool.query(
          "SELECT 1 FROM public.palata_request_matches WHERE request_id = $1 AND expert_id = $2 LIMIT 1",
          [requestId, uid],
        );
        hasMatch = mr.rows.length > 0;
      } catch {
        return res.status(503).json({ success: false, error: "Сервис временно недоступен. Мы уже работаем над исправлением." });
      }
    }

    // ── Helpers ────────────────────────────────────────────────────────────────
    async function getUser(userId) {
      if (!userId) return null;
      try {
        const r = await pool.query(
          "SELECT id, email, full_name FROM public.palata_users WHERE id = $1 LIMIT 1",
          [userId],
        );
        return r.rows[0] ?? null;
      } catch { return null; }
    }

    const reqShortId = reqData.id.slice(0, 8).toUpperCase();
    const custEmail  = reqData.customer_email || "";

    function mkPayload(recipientEmail, recipientType, extras = {}) {
      return {
        type,
        requestId:      reqData.id,
        requestShortId: reqShortId,
        requestTitle:   reqData.title        || "—",
        expertiseType:  reqData.direction_name || "—",
        region:         reqData.region_name   || "—",
        currentStatus:  reqData.status        || "—",
        recipientEmail,
        recipientType,
        ...extras,
      };
    }

    // ── 4. Per-event authorisation + server-side recipient determination ─────────
    const payloads = [];

    if (type === "request_created") {
      // Customer notifies themselves after creation
      if (!isCustomer && !isAdmin)
        return res.status(403).json({ success: false, error: "Доступ запрещён." });
      if (custEmail) payloads.push(mkPayload(custEmail, "customer"));

    } else if (type === "expert_proposed") {
      // Customer's request was matched — notify all proposed experts
      if (!isCustomer && !isAdmin)
        return res.status(403).json({ success: false, error: "Доступ запрещён." });
      try {
        const mr = await pool.query(
          `SELECT rm.expert_id, u.email, u.full_name
           FROM   public.palata_request_matches rm
           JOIN   public.palata_users u ON u.id = rm.expert_id
           WHERE  rm.request_id = $1 AND rm.status = 'proposed'`,
          [requestId],
        );
        for (const m of mr.rows) {
          if (m.email)
            payloads.push(mkPayload(m.email, "expert",
              { expertId: m.expert_id, expertName: m.full_name ?? undefined }));
        }
      } catch {
        return res.status(503).json({ success: false, error: "Сервис временно недоступен. Мы уже работаем над исправлением." });
      }

    } else if (type === "expert_matched") {
      // An expert was confirmed for the request — notify customer
      if (!isCustomer && !isAdmin)
        return res.status(403).json({ success: false, error: "Доступ запрещён." });
      if (custEmail) payloads.push(mkPayload(custEmail, "customer"));

    } else if (type === "contacts_opened_customer") {
      // Expert opened customer contacts → notify customer
      if (!hasMatch && !isAdmin)
        return res.status(403).json({ success: false, error: "Доступ запрещён." });
      if (custEmail)
        payloads.push(mkPayload(custEmail, "customer",
          { expertId: uid, expertName: authUser.full_name ?? undefined }));

    } else if (type === "contacts_opened_expert") {
      // Customer opened expert contacts → notify the assigned expert
      if (!isCustomer && !isAdmin)
        return res.status(403).json({ success: false, error: "Доступ запрещён." });
      if (reqData.assigned_expert_id) {
        const exp = await getUser(reqData.assigned_expert_id);
        if (exp?.email)
          payloads.push(mkPayload(exp.email, "expert",
            { expertId: exp.id, expertName: exp.full_name ?? undefined }));
      }

    } else if (type === "expert_can_take") {
      // Expert confirms proposed start date → notify customer
      if (!hasMatch && !isAdmin)
        return res.status(403).json({ success: false, error: "Доступ запрещён." });
      // canStartFrom is a plain date string — safe to forward, but sanitise length
      const safeStart = typeof canStartFrom === "string" && canStartFrom.length <= 64
        ? canStartFrom : undefined;
      if (custEmail)
        payloads.push(mkPayload(custEmail, "customer", {
          expertId:     uid,
          expertName:   authUser.full_name ?? undefined,
          canStartFrom: safeStart,
        }));

    } else if (type === "request_in_progress") {
      // Expert takes the work → notify customer
      if (!hasMatch && !isAdmin)
        return res.status(403).json({ success: false, error: "Доступ запрещён." });
      if (custEmail)
        payloads.push(mkPayload(custEmail, "customer",
          { expertId: uid, expertName: authUser.full_name ?? undefined }));

    } else if (type === "request_completed") {
      // Customer or expert marks completion → notify customer + assigned expert
      if (!isCustomer && !hasMatch && !isAdmin)
        return res.status(403).json({ success: false, error: "Доступ запрещён." });
      if (custEmail) payloads.push(mkPayload(custEmail, "customer"));
      if (reqData.assigned_expert_id) {
        const exp = await getUser(reqData.assigned_expert_id);
        if (exp?.email)
          payloads.push(mkPayload(exp.email, "expert",
            { expertId: exp.id, expertName: exp.full_name ?? undefined }));
      }

    } else if (type === "request_cancelled") {
      // Customer or admin cancels → notify customer + assigned expert
      if (!isCustomer && !isAdmin)
        return res.status(403).json({ success: false, error: "Доступ запрещён." });
      if (custEmail) payloads.push(mkPayload(custEmail, "customer"));
      if (reqData.assigned_expert_id) {
        const exp = await getUser(reqData.assigned_expert_id);
        if (exp?.email)
          payloads.push(mkPayload(exp.email, "expert",
            { expertId: exp.id, expertName: exp.full_name ?? undefined }));
      }

    } else if (type === "taken_by_other") {
      // Expert took the job; notify all OTHER experts who had responded
      if (!hasMatch && !isAdmin)
        return res.status(403).json({ success: false, error: "Доступ запрещён." });
      try {
        const om = await pool.query(
          `SELECT rm.expert_id, u.email, u.full_name
           FROM   public.palata_request_matches rm
           JOIN   public.palata_users u ON u.id = rm.expert_id
           WHERE  rm.request_id = $1
             AND  rm.expert_id != $2
             AND  rm.responded_at IS NOT NULL`,
          [requestId, uid],
        );
        for (const m of om.rows) {
          if (m.email)
            payloads.push(mkPayload(m.email, "expert",
              { expertId: m.expert_id, expertName: m.full_name ?? undefined }));
        }
      } catch {
        return res.status(503).json({ success: false, error: "Сервис временно недоступен. Мы уже работаем над исправлением." });
      }
    }

    // ── 5. Check notify service config ─────────────────────────────────────────
    const notifyUrl   = process.env["NOTIFY_SERVICE_URL"];
    const notifyToken = process.env["NOTIFY_INTERNAL_TOKEN"];
    if (!notifyUrl || !notifyToken) {
      console.warn("[NOTIFY] NOTIFY_SERVICE_URL or NOTIFY_INTERNAL_TOKEN not configured");
      return res.status(503).json({ success: false, error: "Сервис временно недоступен. Мы уже работаем над исправлением." });
    }

    // ── 6. Respond — all security checks are complete ──────────────────────────
    res.status(202).json({ accepted: payloads.length });

    // ── 7. Fire-and-forget: forward to api-server ───────────────────────────────
    if (payloads.length > 0) {
      fetch(`${notifyUrl.replace(/\/$/, "")}/api/notify`, {
        method:  "POST",
        headers: { "Content-Type": "application/json", "x-internal-key": notifyToken },
        body:    JSON.stringify(payloads),
      }).catch(err => console.warn("[NOTIFY] forward failed:", err.message));
    }

  })().catch(err => {
    if (err instanceof UpstreamTimeoutError) return res.status(503).json({ success: false, error: err.userMessage });
    console.error("[NOTIFY] handler error:", err);
    if (!res.headersSent) res.status(500).json({ success: false, error: "Внутренняя ошибка." });
  });
});

if (process.env.PALATA_PILOT === "1") {
  app.use("/api/palata/pilot", pilotRouter({
    pool, requireAuth,
    start: process.env.PALATA_PILOT_START,
    months: process.env.PALATA_PILOT_MONTHS || 3,
  }));
}
// One origin and one Coolify resource. Keep landing pages separate from the SPA shell.
if (process.env.PALATA_PILOT === "1") {
  const { default: landing } = await import("./dist/landing/serve.cjs");
  app.use(landing);
}
app.use(express.static(STATIC_DIR));

// ─── SPA routing: smart 404 + noindex injection ───────────────────────────────

// Paths that should be served as the React SPA
function isKnownSpaRoute(p) {
  if (
    p === "/" || p === "/login" || p === "/register" ||
    p === "/forgot-password" || p === "/reset-password" ||
    p === "/auth/callback" || p === "/expert" ||
    (p === "/pilot" && process.env.PALATA_PILOT === "1")
  ) return true;
  if (/^\/customer(\/.*)?$/.test(p)) return true;
  if (/^\/admin(\/.*)?$/.test(p)) return true;
  if (/^\/requests\/[0-9a-f-]{36}$/.test(p)) return true;
  return false;
}

// Private routes get noindex, nofollow injected at the server level
function isPrivateRoute(p) {
  return (
    p === "/login" || p === "/register" ||
    p === "/forgot-password" || p === "/reset-password" ||
    p === "/auth/callback" ||
    /^\/customer(\/.*)?$/.test(p) ||
    p === "/expert" || p === "/pilot" ||
    /^\/admin(\/.*)?$/.test(p) ||
    /^\/requests\//.test(p)
  );
}

// Cache the SPA shell HTML at first request
let _indexHtml = null;
function getIndexHtml() {
  if (!_indexHtml) {
    try {
      _indexHtml = fs.readFileSync(path.join(STATIC_DIR, "index.html"), "utf-8");
    } catch {
      return null;
    }
  }
  return _indexHtml;
}

app.get(/(.*)/, (req, res) => {
  const p = req.path;

  // API safety net (should be handled above, but guard here too)
  if (p.startsWith("/api/")) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const html = getIndexHtml();
  if (!html) {
    // Build not present (dev mode uses Vite, not this server)
    res.status(503).send("Service unavailable: static build not found");
    return;
  }

  if (!isKnownSpaRoute(p)) {
    // Unknown path → real HTTP 404; React NotFound component renders for UX
    res.status(404).set("Content-Type", "text/html").send(
      html.replace(
        '<meta name="robots" content="index, follow" />',
        '<meta name="robots" content="noindex, nofollow" />'
      )
    );
    return;
  }

  if (isPrivateRoute(p)) {
    // Private SPA route → inject noindex server-side so robots see it in HTML
    res.set("Content-Type", "text/html").send(
      html.replace(
        '<meta name="robots" content="index, follow" />',
        '<meta name="robots" content="noindex, nofollow" />'
      )
    );
    return;
  }

  // Public SPA route → serve as-is
  res.set("Content-Type", "text/html").send(html);
});

app.listen(PORT, process.env.PSE_LOOPBACK_ONLY === "1" ? "127.0.0.1" : "0.0.0.0", () => {
  console.log(`[PALATA-PROD-SERVER] listening on port ${PORT}`);
  console.log(`[PALATA-PROD-SERVER] serving static files from ${STATIC_DIR}`);
  console.log(`[PALATA-PROD-SERVER] proxying /api/auth/* -> ${AUTH_SERVICE_URL}/api/auth/*`);
});
