import { getToken } from "@/lib/authClient";

// ─── Email notification helper ────────────────────────────────────────────────
// Fire-and-forget: never awaited, never blocks UI, never throws.
// The backend determines the recipient, subject, and HTML from its own DB data.
// The browser MUST NOT send recipientEmail, subject, html, or any content field.

export type EmailType =
  | "request_created"
  | "expert_matched"
  | "contacts_opened_customer"
  | "contacts_opened_expert"
  | "expert_can_take"
  | "request_in_progress"
  | "request_completed"
  | "request_cancelled"
  | "expert_proposed"
  | "taken_by_other";

/**
 * Minimal notification event sent to the Palata backend.
 * The backend resolves the recipient, email content, and template server-side.
 * Do NOT add recipientEmail, recipientType, subject, html, or any content here.
 */
export interface NotifyItem {
  type: EmailType;
  requestId: string;
  /** Proposed start date string — only for expert_can_take. Non-sensitive. */
  canStartFrom?: string;
}

// Routes through the Palata backend proxy — never directly to the api-server.
// The backend adds x-internal-key; the token never reaches the browser bundle.
const API_NOTIFY = "/api/palata/notify";

/**
 * Send a notification event to the Palata backend.
 * Always fire-and-forget — never blocks the caller.
 * Requires an active session; silently skips if no token is available.
 */
export function notify(event: NotifyItem): void {
  const token = getToken();
  if (!token) return; // not authenticated — skip silently
  fetch(API_NOTIFY, {
    method:  "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization:  `Bearer ${token}`,
    },
    body: JSON.stringify(event),
  }).catch(() => {
    // silently ignore — the UI must never break because of notifications
  });
}
