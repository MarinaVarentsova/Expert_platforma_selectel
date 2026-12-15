import { deliverInvite } from "./pilot-mail.js";
import { createRequire } from "node:module";
const webpush = process.env.PSE_LIVE === "1" ? null : createRequire(import.meta.url)("web-push");
import { createHash } from "node:crypto";
import { need, eligible, fits } from "./pilot-rules.js";

export const emailTopics = ["invite","orders","market","chat","personal","events","news","reminders"];
export function mailSelection(values) {
  need(Array.isArray(values) && values.every(v=>emailTopics.includes(v)), "Проверьте темы писем",400);
  return [...new Set(values)];
}
export const topics = [
  "orders",
  "market",
  "chat",
  "personal",
  "events",
  "news",
  "reminders",
];
export function vapidConfig(env = process.env) {
  if (!webpush) return null;
  const {
    PALATA_VAPID_PUBLIC_KEY: publicKey,
    PALATA_VAPID_PRIVATE_KEY: privateKey,
    PALATA_VAPID_CONTACT: subject,
  } = env;
  if (!publicKey || !privateKey || !subject) return null;
  webpush.generateRequestDetails(
    { endpoint: "https://fcm.googleapis.com/fcm/send/validation" },
    null,
    { vapidDetails: { publicKey, privateKey, subject } },
  );
  return { publicKey, privateKey, subject };
}
export function validateSubscription(s, chosen) {
  let url;
  try {
    url = new URL(s?.endpoint);
  } catch {}
  need(
    url &&
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      s.endpoint.length < 1900 &&
      url.pathname.length > 1 &&
      /^(fcm\.googleapis\.com|(?:[a-z0-9-]+\.)*push\.services\.mozilla\.com|(?:[a-z0-9-]+\.)*push\.apple\.com|(?:[a-z0-9-]+\.)*notify\.windows\.com)$/.test(
        url.hostname,
      ) &&
      /^[\w-]{87}$/.test(s.keys?.p256dh) &&
      /^[\w-]{22}$/.test(s.keys?.auth) &&
      Array.isArray(chosen) &&
      chosen.length > 0 &&
      chosen.length <= topics.length &&
      chosen.every((t) => topics.includes(t)),
    "Проверьте подписку браузера и выбранные темы",
    400,
  );
  return [
    url.href,
    JSON.stringify({ p256dh: s.keys.p256dh, auth: s.keys.auth }),
    chosen,
  ];
}

// Called inside the originating transaction. Never perform network I/O here.
export async function alertUsers(
  q,
  recipients,
  { topic, title, key, post = null, peer = null, job = null, thread = null },
) {
  if (!recipients.length) return;
  await q(
    `WITH added AS (
 INSERT INTO pse_alerts(recipient,topic,title,dedup,post,peer,job,thread)
 SELECT DISTINCT u.id,$2,$3,$4,$5::uuid,$6::uuid,$7::uuid,$8::uuid FROM palata_users u
 WHERE u.id=ANY($1::uuid[]) AND u.is_active ON CONFLICT DO NOTHING RETURNING *
 )
 INSERT INTO pse_queue(alert,device,channel,due)
 SELECT a.id,NULL::uuid,'email',now() FROM added a
 JOIN pse_preferences p ON p.recipient=a.recipient
 WHERE (p.email_topics IS NULL AND p.fallback AND a.dedup LIKE 'invite:%')
 OR (CASE WHEN a.dedup LIKE 'invite:%' THEN 'invite' ELSE a.topic END)=ANY(p.email_topics)`,
    [recipients, topic, title, key, post, peer, job, thread],
  );
}
const titles = {
  invite: "Вам предложили заказ",
  reply: "Новый отклик на ваше обращение",
  message: "Новое сообщение по заказу",
  offer: "Предложены новые условия",
  confirm: "Вторая сторона подтвердила условия",
  open: "Сотрудничество подтверждено",
  decline: "Отказ от предложения",
  cancel: "Заказ отменён",
  deliver: "Работа сдана",
  finish: "Работа принята",
  revise: "Запрошена доработка",
};
export async function orderAlerts(q, event, period, profileSQL) {
  const { job_id: job, thread_id: thread, actor, action, id } = event;
  if (action === "create" || action === "publish") {
    const [j] = await q("SELECT * FROM palata_pilot_jobs WHERE id=$1", [job]);
    if (j.scope !== "market") return;
    const candidates = await q(
      profileSQL +
        ` WHERE e.directions && $1::uuid[] AND NOT EXISTS(
 SELECT 1 FROM palata_pilot_threads t WHERE t.job_id=$2 AND t.expert_id=p.user_id)`,
      [j.directions, job],
    );
    return alertUsers(
      q,
      candidates
        .filter((p) => eligible(p, period) && fits(p, j))
        .map((p) => p.user_id),
      {
        topic: "market",
        title: "Новый заказ по вашему профилю",
        key: "market:" + job,
        job,
      },
    );
  }
  if (!thread || !Object.hasOwn(titles, action)) return;
  const [t] = await q(
    `SELECT t.*,j.author_id FROM palata_pilot_threads t JOIN palata_pilot_jobs j ON j.id=t.job_id WHERE t.id=$1`,
    [thread],
  );
  if (action === "confirm" && t.opened_at) return;
  await alertUsers(q, [t.expert_id === actor ? t.author_id : t.expert_id], {
    job,
    thread,
    topic: action === "message" ? "chat" : "orders",
    title: titles[action],
    key: action + ":" + id,
  });
}
async function valid(q, a, period, profileSQL) {
  if (
    !a.is_active ||
    a.opened ||
    (a.channel === "push" && !a.topics?.includes(a.topic)) ||
    (a.channel === "email" && !(a.email_topics ?? (a.fallback ? ["invite"] : [])).includes(a.dedup.startsWith("invite:") ? "invite" : a.topic))
  )
    return false;
  if (a.job) {
    const [j] = await q(
      `SELECT j.*, t.state,t.expert_id,EXISTS(SELECT 1 FROM palata_pilot_threads b WHERE b.job_id=j.id AND (b.opened_at IS NOT NULL OR b.expert_id=$2)) AS unavailable
 FROM palata_pilot_jobs j LEFT JOIN palata_pilot_threads t ON t.id=$3 WHERE j.id=$1`,
      [a.job, a.recipient, a.thread],
    );
    if (a.topic === "market" || a.dedup.startsWith("invite:")) {
      if (
        a.dedup.startsWith("invite:") &&
        (
          await q(
            "SELECT id FROM palata_pilot_events WHERE thread_id=$1 AND actor=$2 LIMIT 1",
            [a.thread, a.recipient],
          )
        ).length
      )
        return false;
      if (
        a.topic === "market"
          ? j.scope !== "market" || j.unavailable
          : j.scope !== "direct" ||
            j.target_id !== a.recipient ||
            j.state !== "talk"
      )
        return false;
      const [p] = await q(profileSQL + " WHERE p.user_id=$1", [a.recipient]);
      return eligible(p, period) && fits(p, j);
    }
    if (j.expert_id !== a.recipient && j.author_id !== a.recipient)
      return false;
    if (
      ["declined", "cancelled", "done"].includes(j.state) &&
      !/^(decline|cancel|finish):/.test(a.dedup)
    )
      return false;
    if (/^(offer|confirm|reply):/.test(a.dedup) && j.state !== "talk")
      return false;
  }
  if (a.post) {
    if (a.peer) return a.role === "admin";
    const [p] = await q(
      `SELECT p.cancelled,p.starts,p.revision,r.attending,p.expires<=now() expired,p.starts<=now() started
 FROM pse_posts p JOIN pse_inbox i ON i.post=p.id LEFT JOIN pse_rsvp r USING(post,recipient)
 WHERE p.id=$1 AND i.recipient=$2`,
      [a.post, a.recipient],
    );
    if (!p || a.role !== "expert") return false;
    if (a.dedup.startsWith("update:"))
      return p.attending && a.dedup.endsWith(":" + p.revision);
    if (p.expired || p.cancelled) return false;
    if (a.topic === "events" && (p.started || p.attending === false))
      return false;
    if (a.topic === "reminders")
      return p.attending && !p.started && a.dedup.endsWith(":" + p.revision);
  }
  return true;
}
export function pushPayload(a) {
  return JSON.stringify({
    id: a.alert,
    device: createHash("sha256").update(a.endpoint).digest("hex"),
    text: a.dedup.startsWith("test:")
      ? "Проверка уведомлений ПСЭ"
      : a.topic === "market"
        ? "Есть новые заказы по вашему профилю"
        : a.dedup.startsWith("invite:")
          ? "Вам предложили заказ в ПСЭ"
          : a.topic === "orders" || a.topic === "chat"
            ? "Есть обновление по заказу"
            : a.topic === "reminders"
              ? "Скоро начнётся мероприятие ПСЭ"
              : a.topic === "events"
                ? "Обновление по мероприятию ПСЭ"
                : "Новое сообщение ПСЭ",
    group: a.topic === "market" ? "market" : a.alert,
  });
}
export async function processQueue({
  pool,
  vapid,
  profileSQL,
  period,
  transport = webpush?.sendNotification,
  mailTransport = deliverInvite,
}) {
  let c = await pool.connect();
  const q = async (sql, args) => (await c.query(sql, args)).rows;
  try {
    await q("BEGIN");
    const reminders =
      await q(`SELECT p.id,p.revision,array_agg(r.recipient) AS users FROM pse_posts p JOIN pse_rsvp r ON r.post=p.id
 WHERE r.attending AND NOT p.cancelled AND p.starts>now() AND p.starts<=now()+interval '1 hour'
 AND NOT EXISTS (SELECT 1 FROM pse_alerts a WHERE a.post=p.id AND a.recipient=r.recipient AND a.dedup='reminder:'||p.id||':'||p.revision)
 GROUP BY p.id`);
    for (const r of reminders)
      await alertUsers(q, r.users, {
        topic: "reminders",
        title: "Мероприятие начнётся в течение часа",
        post: r.id,
        key: "reminder:" + r.id + ":" + r.revision,
      });
    const tasks = await q(
      `WITH claimed AS (UPDATE pse_queue SET due=now()+interval '3 minutes', attempts=attempts+1
 WHERE id IN (SELECT id FROM pse_queue WHERE status='waiting' AND due<=now() AND (channel='email' OR (channel='push' AND $1))
 ORDER BY due LIMIT 10 FOR UPDATE SKIP LOCKED) RETURNING *) SELECT * FROM claimed`,
      [!!vapid],
    );
    await q("COMMIT");
    const grouped = new Set();
    for (const t of tasks) {
      const [a] = await q(
        `SELECT a.*,z.alert,z.channel,d.endpoint,d.keys,d.topics,p.fallback,p.email_topics,u.is_active,u.role,u.email
 FROM pse_queue z JOIN pse_alerts a ON a.id=z.alert JOIN palata_users u ON u.id=a.recipient
 LEFT JOIN pse_devices d ON d.id=z.device AND d.recipient=a.recipient LEFT JOIN pse_preferences p ON p.recipient=a.recipient WHERE z.id=$1`,
        [t.id],
      );
      if (!a) continue;
      let status = "skipped";
      if (await valid(q, a, period(), profileSQL)) {
        if (t.channel==="push" && a.topic === "market" && grouped.has(t.device)) status = "grouped";
        else
          try {
            c.release();
            c = null;
            try {
              if (t.channel === "email")
                await mailTransport({ email: a.email, alert: a.alert, topic:a.dedup.startsWith("invite:")?"invite":a.topic });
              else
                await transport(
                  { endpoint: a.endpoint, keys: a.keys },
                  pushPayload(a),
                  { vapidDetails: vapid, TTL: 900, timeout: 5000 },
                );
            } finally {
              c = await pool.connect();
            }
            if (a.topic === "market") grouped.add(t.device);
            status = "accepted";
          } catch (e) {
            if (t.channel === "push" && [404, 410].includes(e.statusCode)) {
              await q("DELETE FROM pse_devices WHERE id=$1", [t.device]);
              continue;
            }
            status =
              t.attempts >= 4 || [400, 401, 403, 413].includes(e.statusCode)
                ? "failed"
                : "waiting";
          }
      }
      await q(
        `UPDATE pse_queue SET status=$2,finished=CASE WHEN $2='waiting' THEN NULL ELSE now() END,
 due=now()+interval '15 seconds'*power(3,attempts-1) WHERE id=$1`,
        [t.id, status],
      );
    }
  } catch (err) {
    if (c) await q("ROLLBACK");
    throw err;
  } finally {
    c?.release();
  }
}
export function startWorker(opts) {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await processQueue(opts);
    } catch (e) {
      console.error("[pilot-delivery]", e.code || e.name);
    } finally {
      busy = false;
    }
  }, 5000);
  timer.unref();
  return timer;
}
