import { Router } from "express";
import { createHash } from "node:crypto";
import { need, uuid, eligible, field } from "./pilot-rules.js";
import { checkLimit } from "./palata-rate-limit.js";
import { mailSelection, alertUsers, validateSubscription } from "./pilot-alerts.js";

const text = (v, n, min = 0) => field(v, n, min, true);
const filterKeys = [
  "directions",
  "regions",
  "sro",
  "formats",
  "goals",
  "contributions",
  "committee",
  "frequency",
  "terms",
];
export function selectAudience(people, filter) {
  need(
    filter &&
      ["all", "group", "individual"].includes(filter.mode) &&
      Object.keys(filter).every((k) =>
        ["mode", "include", "exclude", ...filterKeys].includes(k),
      ),
    "Проверьте выбор аудитории",
    400,
  );
  const keys = filterKeys.filter((k) => filter[k]?.length);
  for (const [k, v] of Object.entries(filter))
    if (k !== "mode")
      need(
        Array.isArray(v) &&
          v.every((value) => typeof value === "string" && value.length <= 160),
        "Проверьте фильтры",
        400,
      );
  need(
    filter.mode !== "group" || keys.length,
    "Выберите хотя бы один критерий",
    400,
  );
  need(
    filter.mode !== "individual" || filter.include?.length,
    "Отметьте получателей",
    400,
  );
  return people.filter((p) => {
    if (filter.exclude?.includes(p.number)) return false;
    if (filter.mode === "all") return true;
    if (filter.mode === "individual") return filter.include.includes(p.number);
    return keys.every((k) => {
      const values =
        k === "sro"
          ? [p.sro ? "yes" : "no"]
          : (p[k] ?? p.participation?.[k] ?? []);
      return filter[k].some((v) =>
        Array.isArray(values) ? values.includes(v) : values === v,
      );
    });
  });
}
function link(value) {
  if (!value) return "";
  let url;
  try {
    url = new URL(value);
  } catch {}
  need(
    url?.protocol === "https:" &&
      !url.username &&
      !url.password &&
      url.href.length < 1800,
    "Нужна ссылка, которая начинается с https://",
    400,
  );
  return url.href;
}
function content(input, publishing) {
  const { kind } = input;
  need(
    ["news", "personal", "events"].includes(kind),
    "Выберите тип сообщения",
    400,
  );
  const result = {
    kind,
    title: text(input.title, 140, publishing ? 1 : 0),
    body: text(input.body, 5000, publishing ? 1 : 0),
    replies: kind === "personal" || input.replies === true,
  };
  const date = (v) => {
    const d = new Date(v);
    need(
      typeof v === "string" &&
        Number.isFinite(d.getTime()) &&
        (!publishing || d.getTime() > Date.now()),
      "Укажите дату и время в будущем",
      400,
    );
    return d.toISOString();
  };
  if (kind === "events") {
    const duration = Number(input.duration || 60),
      capacity = Number(input.capacity || 0);
    need(
      Number.isInteger(duration) &&
        duration > 0 &&
        duration <= 1440 &&
        Number.isInteger(capacity) &&
        capacity >= 0 &&
        capacity < 100000,
      "Проверьте длительность и число мест",
      400,
    );
    Object.assign(result, {
      duration,
      capacity,
      speaker: text(input.speaker, 180, publishing ? 1 : 0),
      starts: input.starts ? date(input.starts) : null,
      join: link(input.join),
    });
    if (publishing)
      need(
        result.starts && result.join,
        "Укажите время и ссылку подключения",
        400,
      );
  } else {
    Object.assign(result, {
      expires: input.expires ? date(input.expires) : null,
      url: link(input.url),
      label: text(input.label, 60),
    });
    if (publishing)
      need(
        !!result.url === !!result.label,
        "Укажите и действие, и ссылку или оставьте оба поля пустыми",
        400,
      );
  }
  return result;
}
function cleanPost(row) {
  const { join, ...safe } = row.content;
  return {
    ...row,
    content: safe,
    ...(row.attending && !row.cancelled && !row.ended ? { join } : {}),
  };
}
const recipientSQL = `SELECT p.id,p.content,p.published,p.cancelled,p.starts,p.expires,p.revision,i.opened,i.hidden,i.closed,r.attending,
 EXISTS(SELECT 1 FROM pse_history h WHERE h.post=i.post AND h.recipient=i.recipient AND h.action='reply') AS has_dialog,
 coalesce(p.expires<=now() OR p.starts+(p.content->>'duration')::integer*interval '1 minute'<=now(),false) AS ended
 FROM pse_inbox i JOIN pse_posts p ON p.id=i.post LEFT JOIN pse_rsvp r ON r.post=i.post AND r.recipient=i.recipient
 WHERE i.recipient=$1`;
export function communicationRouter({
  pool,
  requireAuth,
  period,
  profileSQL,
  vapid,
}) {
  const router = Router();
  async function handle(req, res) {
    const auth = await requireAuth(req);
    need(auth.ok, "Войдите в личный кабинет", auth.status || 401);
    const uid = auth.userId,
      admin = auth.role === "admin",
      expert = auth.role === "expert",
      write = req.method === "POST";
    const b = req.body || {},
      action = b.action;
    if (write)
      need(
        checkLimit("comms:" + uid, 100, 60000).allowed,
        "Попробуйте через минуту",
        429,
      );
    const c = await pool.connect();
    const q = async (sql, args = []) => (await c.query(sql, args)).rows,
      one = async (...args) => (await q(...args))[0];
    const history = (id, recipient, type, body = "") =>
      one(
        `INSERT INTO pse_history(post,recipient,actor,action,body) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [id, recipient, uid, type, body],
      );
    async function run() {
      need(
        await one(
          "SELECT id FROM palata_users WHERE id=$1 AND role=$2 AND is_active",
          [uid, auth.role],
        ),
      );
      if (!write) {
        if (req.params.alert) {
          need(uuid(req.params.alert));
          const a = await one(
            "SELECT a.id,a.post,a.job,a.thread,e.public_no::text AS peer FROM pse_alerts a LEFT JOIN palata_pilot_profiles e ON e.user_id=a.peer WHERE a.recipient=$1 AND a.id=$2",
            [uid, req.params.alert],
          );
          need(a, "Уведомление недоступно", 404);
          return a;
        }
        if (req.params.id) {
          const id = req.params.id;
          need(uuid(id));
          if (admin) {
            const post = await one("SELECT * FROM pse_posts WHERE id=$1", [id]);
            need(post);
            const people = await q(
              `SELECT e.public_no::text AS number,u.full_name AS name,i.opened,i.closed,r.attending,a.full_name AS owner,
 (SELECT max(h.created) FROM pse_history h WHERE h.post=i.post AND h.recipient=i.recipient AND h.action='reply') AS latest
 FROM pse_inbox i JOIN palata_users u ON u.id=i.recipient JOIN palata_pilot_profiles e ON e.user_id=u.id
 LEFT JOIN palata_users a ON a.id=i.owner_id LEFT JOIN pse_rsvp r ON r.post=i.post AND r.recipient=i.recipient
 WHERE i.post=$1 ORDER BY latest DESC NULLS LAST,e.public_no`,
              [id],
            );
            const history = await q(
              `SELECT h.body,h.created,h.action,e.public_no::text AS number,u.full_name AS actor,h.actor=h.recipient AS incoming FROM pse_history h JOIN palata_users u ON u.id=h.actor LEFT JOIN palata_pilot_profiles e ON e.user_id=h.recipient WHERE h.post=$1 ORDER BY h.id`,
              [id],
            );
            return { post, people, history };
          }
          need(expert);
          const p = await one(recipientSQL + " AND p.id=$2", [uid, id]);
          need(p, "Сообщение недоступно", 404);
          return {
            post: cleanPost(p),
            history: await q(
              `SELECT body,created,actor=recipient AS incoming,action FROM pse_history WHERE post=$1 AND recipient=$2 AND action='reply' ORDER BY id`,
              [id, uid],
            ),
          };
        }
        const alerts = await q(
          `SELECT a.id,a.title,a.topic,a.job,a.thread,a.post,a.opened,a.created,a.dedup LIKE 'reply:%' AS response,e.public_no::text AS peer FROM pse_alerts a
 LEFT JOIN palata_pilot_profiles e ON e.user_id=a.peer WHERE a.recipient=$1 ORDER BY a.created DESC LIMIT 200`,
          [uid],
        );
        const { unread } = await one(
          "SELECT count(*)::int AS unread FROM pse_alerts WHERE recipient=$1 AND opened IS NULL",
          [uid],
        );
        if (req.query.bell) return { alerts: alerts.slice(0, 5), unread };
        const posts = admin
          ? await q(`SELECT p.id,p.published,p.starts,p.expires,p.cancelled,p.revision,p.content->>'title' AS title,p.content->>'kind' AS kind,
 count(i.recipient)::int AS total,count(i.opened)::int AS reads,count(*) FILTER (WHERE r.attending)::int AS going,count(*) FILTER (WHERE NOT r.attending)::int AS declined,
 (SELECT count(DISTINCT h.recipient)::int FROM pse_history h JOIN pse_inbox v ON v.post=h.post AND v.recipient=h.recipient WHERE h.post=p.id AND h.action='reply' AND h.actor=h.recipient AND NOT v.closed) AS dialogs
 FROM pse_posts p LEFT JOIN pse_inbox i ON i.post=p.id LEFT JOIN pse_rsvp r ON r.post=i.post AND r.recipient=i.recipient GROUP BY p.id ORDER BY p.updated DESC`)
          : expert
            ? (await q(recipientSQL + " ORDER BY p.published DESC", [uid])).map(
                cleanPost,
              )
            : [];
        const prefs = await one(
          "SELECT fallback,email_topics FROM pse_preferences WHERE recipient=$1",
          [uid],
        );
        const devices = await q(
          "SELECT id,topics,endpoint FROM pse_devices WHERE recipient=$1",
          [uid],
        );
        return {
          alerts,
          unread,
          posts,
          publicKey: vapid?.publicKey || null,
          fallback: !!prefs?.fallback,
          emailTopics:prefs?.email_topics ?? (prefs?.fallback ? ["invite"] : []),
          devices: devices.map(({ endpoint, ...d }) => ({
            ...d,
            hash: createHash("sha256").update(endpoint).digest("hex"),
          })),
        };
      }
      if (action === "subscribe") {
        need(vapid, "Уведомления браузера пока не настроены", 503);
        const values = validateSubscription(b.subscription, b.topics);
        const d = await one(
          `INSERT INTO pse_devices(recipient,endpoint,keys,topics) VALUES ($1,$2,$3,$4)
 ON CONFLICT(endpoint) DO UPDATE SET keys=excluded.keys,topics=excluded.topics WHERE pse_devices.recipient=excluded.recipient RETURNING id`,
          [uid, ...values],
        );
        need(d, "Отключите прежнюю подписку и повторите", 409);
        return d;
      }
      if (action === "unsubscribe") {
        need(uuid(b.device));
        await q("DELETE FROM pse_devices WHERE recipient=$1 AND id=$2", [
          uid,
          b.device,
        ]);
        return {};
      }
      if (action === "emailTopics") {
        need(expert);
        const chosen=mailSelection(b.topics);
        await q("INSERT INTO pse_preferences(recipient,fallback,email_topics) VALUES($1,$2,$3) ON CONFLICT(recipient) DO UPDATE SET fallback=excluded.fallback,email_topics=excluded.email_topics",[uid,chosen.includes("invite"),chosen]);
        return {};
      }
      if (action === "test") {
        need(vapid);
        need(uuid(b.device) && checkLimit("pse-test:" + uid, 5, 60000).allowed);
        const d = await one(
          "SELECT topics FROM pse_devices WHERE recipient=$1 AND id=$2",
          [uid, b.device],
        );
        need(d);
        const a = await one(
          "INSERT INTO pse_alerts(recipient,topic,title,dedup) VALUES ($1,$2,'Проверка уведомлений ПСЭ','test:'||gen_random_uuid()::text) RETURNING id",
          [uid, d.topics[0]],
        );
        await q(
          "INSERT INTO pse_queue(alert,device,channel,due) VALUES ($1,$2,'push',now()+interval '10 seconds')",
          [a.id, b.device],
        );
        return a;
      }
      if (action === "openJob") {
        need(uuid(b.job));
        await q(
          "UPDATE pse_alerts SET opened=now() WHERE job=$1 AND recipient=$2 AND opened IS NULL",
          [b.job, uid],
        );
        return {};
      }
      if (action === "read") {
        need(uuid(b.alert));
        const a = await one(
          "UPDATE pse_alerts SET opened=coalesce(opened,now()) WHERE id=$1 AND recipient=$2 RETURNING job,thread,post",
          [b.alert, uid],
        );
        need(a, "Уведомление недоступно", 404);
        return a;
      }
      if (action === "readAll") {
        await q(
          "UPDATE pse_alerts SET opened=now() WHERE recipient=$1 AND opened IS NULL",
          [uid],
        );
        return {};
      }
      if (["preview", "draft", "publish"].includes(action)) {
        need(admin);
        const data = content(b.content || {}, action !== "draft"),
          filter = b.filter;
        const users = await q(
          profileSQL + " WHERE e.id IS NOT NULL ORDER BY p.public_no",
        );
        const list = selectAudience(
          users.filter((p) => eligible(p, period())),
          filter,
        );
        const digest = createHash("sha256")
          .update(JSON.stringify([data, list.map((p) => p.user_id)]))
          .digest("hex");
        if (action === "preview")
          return { digest, numbers: list.map((p) => p.number), content: data };
        const send = action === "publish";
        if (send) {
          need(list.length, "Подходящих получателей нет", 400);
          need(
            digest === b.digest,
            "Состав группы или сообщение изменились. Повторите просмотр.",
            409,
          );
        }
        need(uuid(b.id), "Обновите страницу", 400);
        const saved = await one(
          `INSERT INTO pse_posts(id,author,content,audience,published,starts,expires) VALUES ($1,$2,$3,$4,CASE WHEN $5 THEN now() END,$6,$7)
 ON CONFLICT(id) DO UPDATE SET content=excluded.content,audience=excluded.audience,published=excluded.published,starts=excluded.starts,expires=excluded.expires,updated=now(),revision=pse_posts.revision+1
 WHERE pse_posts.published IS NULL AND pse_posts.revision=$8 RETURNING id`,
          [
            b.id,
            uid,
            JSON.stringify(data),
            JSON.stringify(filter),
            send,
            data.starts || null,
            data.expires || null,
            b.revision || 0,
          ],
        );
        need(saved, "Черновик изменился или сообщение уже отправлено", 409);
        await history(saved.id, null, action);
        if (send) {
          const ids = list.map((p) => p.user_id);
          await q(
            "INSERT INTO pse_inbox(post,recipient) SELECT $1,unnest($2::uuid[])",
            [saved.id, ids],
          );
          await alertUsers(q, ids, {
            topic: data.kind,
            title: data.title,
            key: "post:" + saved.id,
            post: saved.id,
          });
        }
        return { id: saved.id, total: send ? list.length : 0 };
      }
      need(uuid(b.id));
      const post = await one(
        "SELECT * FROM pse_posts WHERE id=$1 AND published IS NOT NULL FOR UPDATE",
        [b.id],
      );
      need(post);
      const id = post.id;
      if (action === "change" || action === "cancel") {
        need(admin && post.content.kind === "events" && !post.cancelled);
        need(
          b.revision === post.revision,
          "Данные уже изменились. Откройте мероприятие заново",
          409,
        );
        const cancel = action === "cancel";
        const data = cancel
          ? post.content
          : content({ ...post.content, starts: b.starts, join: b.join }, true);
        await q(
          "UPDATE pse_posts SET content=$1,starts=$2,cancelled=$3,updated=now(),revision=revision+1 WHERE id=$4",
          [JSON.stringify(data), data.starts, cancel, id],
        );
        await history(id, null, action, data.starts);
        const attending = await q(
          "SELECT recipient FROM pse_rsvp WHERE post=$1 AND attending",
          [id],
        );
        await alertUsers(
          q,
          attending.map((p) => p.recipient),
          {
            topic: "events",
            title: cancel
              ? "Мероприятие отменено"
              : "Обновлены время или ссылка мероприятия",
            post: id,
            key: "update:" + id + ":" + (post.revision + 1),
          },
        );
        return {};
      }
      need(expert || admin);
      if (admin) need(/^\d{1,15}$/.test(b.number));
      const inbox = await one(
        `SELECT i.* FROM pse_inbox i JOIN palata_pilot_profiles e ON e.user_id=i.recipient WHERE i.post=$1 AND ` +
          (admin ? "e.public_no=$2" : "i.recipient=$2"),
        [id, admin ? b.number : uid],
      );
      need(inbox);
      const to = inbox.recipient;
      if (action === "open") {
        if (!admin)
          await q(
            "UPDATE pse_inbox SET opened=coalesce(opened,now()) WHERE post=$1 AND recipient=$2",
            [id, uid],
          );
        await q(
          "UPDATE pse_alerts SET opened=now() WHERE post=$1 AND recipient=$2 AND opened IS NULL AND (peer IS NULL OR peer=$3)",
          [id, uid, to],
        );
        return {};
      }
      if (action === "hide") {
        need(expert);
        await q(
          "UPDATE pse_inbox SET hidden=now() WHERE post=$1 AND recipient=$2",
          [id, uid],
        );
        return {};
      }
      if (action === "rsvp") {
        need(
          expert &&
            post.starts &&
            !post.cancelled &&
            +new Date(post.starts) > Date.now() &&
            typeof b.attending === "boolean",
          "Запись закрыта",
          409,
        );
        if (b.attending && post.content.capacity) {
          const { n } = await one(
            "SELECT count(*)::int AS n FROM pse_rsvp WHERE post=$1 AND attending AND recipient<>$2",
            [id, uid],
          );
          need(n < post.content.capacity, "Свободных мест больше нет", 409);
        }
        const changed = await one(
          `INSERT INTO pse_rsvp(post,recipient,attending) VALUES ($1,$2,$3) ON CONFLICT(post,recipient)
 DO UPDATE SET attending=excluded.attending,changed=now() WHERE pse_rsvp.attending<>excluded.attending RETURNING post`,
          [id, uid, b.attending],
        );
        if (changed)
          await history(id, uid, b.attending ? "register" : "withdraw");
        return {};
      }
      if (action === "take" || action === "close") {
        need(admin && !inbox.closed);
        await q(
          "UPDATE pse_inbox SET owner_id=$3,closed=$4 WHERE post=$1 AND recipient=$2",
          [id, to, uid, action === "close"],
        );
        await history(id, to, action);
        return {};
      }
      need(
        action === "reply" && post.content.replies && !inbox.closed,
        "Диалог закрыт",
        409,
      );
      const h = await history(id, to, action, text(b.body, 2000, 1));
      const ids = admin
        ? [to]
        : (
            await q(
              "SELECT id FROM palata_users WHERE role='admin' AND is_active AND ($1::uuid IS NULL OR id=$1)",
              [inbox.owner_id],
            )
          ).map((u) => u.id);
      await alertUsers(q, ids, {
        topic: "personal",
        title: admin ? "Ответ ПСЭ" : "Участник ответил на сообщение",
        post: id,
        peer: admin ? null : to,
        key: "reply:" + h.id,
      });
      return {};
    }
    try {
      if (write) await q("BEGIN");
      const result = await run();
      if (write) await q("COMMIT");
      res.json(result);
    } catch (e) {
      if (write) await q("ROLLBACK");
      throw e;
    } finally {
      c.release();
    }
  }
  router.get("/", handle);
  router.get("/alert/:alert", handle);
  router.get("/:id", handle);
  router.post("/", handle);
  return router;
}
