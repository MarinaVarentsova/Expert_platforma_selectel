import { visibleCredentials } from "./profile-visibility.js";
import { ownProfile, saveAccount, otherDirection } from "./pilot-profile.js";
import { communicationRouter } from "./pilot-communications.js";
import { mailSelection, orderAlerts, startWorker, vapidConfig } from "./pilot-alerts.js";
import { Router } from "express";
import { checkLimit } from "./palata-rate-limit.js";
import {
  calendar,
  eligible,
  checkOffer,
  field,
  formats,
  contributions,
  cleanParticipation,
  fits,
  need,
  nextThread,
  PilotError,
  uuid, checkCredentials,
} from "./pilot-rules.js";

export const profileSQL = `SELECT p.user_id,p.public_no::text AS number,p.formats,p.remote,p.topics,p.contributions,p.participation,p.other_direction,p.extra_directions,
 p.sro_checked_at IS NOT NULL AS sro,e.directions,e.regions,e.accepts_requests,e.business_trip_ready,e.experience_years,
 EXISTS(SELECT 1 FROM palata_regions r WHERE r.name='Вся Россия' AND r.id=ANY(e.regions)) AS nationwide
 FROM palata_pilot_profiles p LEFT JOIN palata_pilot_eligible e ON e.id=p.user_id`;
const activeSQL = `SELECT j.*,j.due::text AS due,p.public_no::text AS target_no,
 w.state AS result FROM palata_pilot_jobs j
 LEFT JOIN palata_pilot_profiles p ON p.user_id=j.target_id
 LEFT JOIN palata_pilot_threads w ON w.job_id=j.id AND w.opened_at IS NOT NULL`;
const threadSQL = `SELECT t.*, t.due::text AS due,p.public_no::text AS number
 FROM palata_pilot_threads t JOIN palata_pilot_profiles p ON p.user_id=t.expert_id`;
function publicJob(j, me, admin) {
  const { author_id, target_id, review_author, nonce, parent_id, ...visible } =
    j;
  return {
    ...visible,
    own: author_id === me,
    parent_id: author_id === me || admin ? parent_id : null,
    target_no: author_id === me || admin ? visible.target_no : null,
  };
}
function publicExpert(p, admin) {
  const {
    user_id,
    contributions,
    topics,
    participation,
    internal_name,
    other_direction,
    extra_directions,
    ...card
  } = p;
  return admin
    ? {
        ...card,
        contributions,
        topics,
        participation,
        internal_name,
        other_direction,
        extra_directions,
      }
    : {...card, qualifications: visibleCredentials(participation)};
}
const validList = (xs, set) =>
  Array.isArray(xs) && xs.every((x) => set.includes(x));
// Drafts belong only to the authenticated expert. No public card or notification is created.
function validDraft(d) {
  const strings=(v,max)=>Array.isArray(v)&&v.length<=max&&v.every(x=>typeof x==="string"&&x.length<=100);
  return d && typeof d==="object" && !Array.isArray(d) && JSON.stringify(d).length<=45000 &&
    ["years","education","bio","topics","sroNumber"].every(k=>typeof d[k]==="string") &&
    ["trip","remote","accepts","shareCredentials","sroClaim"].every(k=>typeof d[k]==="boolean") &&
    (d.other===null||typeof d.other==="string") &&
    strings(d.area,150)&&strings(d.extras,300)&&strings(d.work,30)&&strings(d.contributions,60)&&
    d.answers && typeof d.answers==="object" && !Array.isArray(d.answers) &&
    Object.entries(d.answers).every(([k,v])=>["committee","goals","hiddenCredentials"].includes(k)?strings(v,100):
      ["declined","shareCredentials","notificationsPending"].includes(k)?typeof v==="boolean":typeof v==="string");
}
async function draftState(one,uid) {
  const ready=await one("SELECT to_regclass('public.palata_expert_drafts') IS NOT NULL AS ready");
  if(!ready.ready)return {draftEnabled:false};
  const row=await one("SELECT revision,answers FROM public.palata_expert_drafts WHERE user_id=$1",[uid]);
  return {draftEnabled:true,draftRevision:row?.revision??null,draft:row?.answers??null};
}
async function writeDraft(one,uid,revision,data) {
  const row=await one(`INSERT INTO public.palata_expert_drafts(user_id,answers)
    VALUES($1,$2::jsonb) ON CONFLICT(user_id) DO UPDATE SET answers=excluded.answers,
    revision=gen_random_uuid(),updated_at=now() WHERE palata_expert_drafts.revision=$3::uuid RETURNING revision`,
    [uid,data===null?null:JSON.stringify(data),revision]);
  need(row,"Анкета изменилась в другой вкладке. Перед обновлением страницы скопируйте свои изменения.",409);
  return row.revision;
}
export function pilotRouter({
  pool,
  requireAuth,
  start,
  months,
  clock = () => new Date(),
  vapid = vapidConfig(),
  worker = true,
  transport,
  mailTransport,
}) {
  const router = Router();
  router.use((req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
  });
  const options = {
    pool,
    requireAuth,
    period: () => calendar(start, months, clock()),
    profileSQL,
    vapid: null,
    transport,
    mailTransport,
  };
  router.use("/comms", communicationRouter(options));
  if (worker) startWorker(options);
  router.get("/schedule", (_req, res) =>
    res.json(calendar(start, months, clock())),
  );
  async function handle(req, res) {
    const auth = await requireAuth(req);
    need(auth.ok, "Нужно войти в личный кабинет", auth.status || 401);
    const uid = auth.userId,
      role = auth.role,
      admin = role === "admin",
      expert = role === "expert";
    const period = calendar(start, months, clock());
    const write = req.method === "POST";
    const b = req.body || {};
    if (write) {
      need(
        checkLimit("pilot:" + uid, 50, 60000).allowed,
        "Слишком много действий. Попробуйте через минуту.",
        429,
      );
      if (b.action === "create")
        need(
          checkLimit("pilot-create:" + uid, 5, 3600000).allowed,
          "Лимит обращений за час исчерпан.",
          429,
        );
    }
    const client = await pool.connect();
    const many = async (q, p = []) => (await client.query(q, p)).rows;
    const one = async (q, p) => (await many(q, p))[0];
    const event = async (job, thread, action, body = "") => {
      const row = await one(
        "INSERT INTO palata_pilot_events(job_id,thread_id,actor,action,body) VALUES ($1,$2,$3,$4,$5) RETURNING *",
        [job, thread, uid, action, body],
      );
      await orderAlerts(many, row, period, profileSQL);
    };
    const byNumber = async (n) => {
      need(/^\d{1,15}$/.test(String(n)), "Выберите адресата", 400);
      const p = await one(profileSQL + " WHERE p.public_no=$1", [n]);
      need(p, "Участник не найден", 404);
      return p;
    };
    try {
      if (write) await many("BEGIN");
      const profile = expert
        ? await one(profileSQL + " WHERE p.user_id=$1", [uid])
        : null;
      const can = expert && eligible(profile, period);
      const dirs = async () =>
        many(
          "SELECT id,name FROM palata_expertise_directions WHERE is_active ORDER BY sort_order,name",
        );
      const regions = async () =>
        many("SELECT id,name FROM palata_regions ORDER BY (name='Вся Россия') DESC,sort_order,name");
      async function validateDirections(ids) {
        need(
          validList(
            ids,
            (await dirs()).map((d) => d.id),
          ) && new Set(ids).size === ids.length,
          "Проверьте направления",
          400,
        );
        return [...new Set(ids)];
      }
      const mayCreate =
        admin || (period.phase !== "pending" && (role === "customer" || can));
      if (!write && req.path === "/report") {
        need(admin);
        const report =
          await many(`SELECT j.id,j.created_at,j.source,j.kind,j.scope,
          j.directions,coalesce(w.state,'waiting') AS state, w.price, w.opened_at,
          (SELECT count(*)::int FROM palata_pilot_threads t WHERE t.job_id=j.id) AS discussions,
          (SELECT min(e.created_at) FROM palata_pilot_events e
           WHERE e.job_id=j.id AND e.actor<>j.author_id AND e.action IN ('reply','message','offer','decline','confirm')) AS first_reply
          FROM palata_pilot_jobs j LEFT JOIN palata_pilot_threads w ON w.job_id=j.id AND w.opened_at IS NOT NULL
          ORDER BY j.created_at DESC`);
        return res.json(report);
      }
      if (!write && req.params.thread) {
        need(uuid(req.params.thread));
        const t = await one(
          `SELECT t.id,t.job_id,t.expert_id,j.author_id,t.opened_at,t.state
        FROM palata_pilot_threads t JOIN palata_pilot_jobs j ON j.id=t.job_id
        WHERE t.id=$1 AND (j.author_id=$2 OR t.expert_id=$2)`,
          [req.params.thread, uid],
        );
        need(t);
        const events = await many(
          `SELECT id,actor=$2 AS mine,action,body,created_at FROM palata_pilot_events
         WHERE thread_id=$1 ORDER BY id`,
          [t.id, uid],
        );
        const contact =
          t.opened_at && t.state !== "cancelled"
            ? await one(
                "SELECT full_name,phone,email FROM palata_users WHERE id=$1",
                [uid === t.author_id ? t.expert_id : t.author_id],
              )
            : null;
        return res.json({ events, contact });
      }
      if (!write) {
        const mine = await many(
          activeSQL +
            ` WHERE j.author_id=$1 OR j.target_id=$1 OR $2::boolean
       OR EXISTS(SELECT 1 FROM palata_pilot_threads t WHERE t.job_id=j.id AND t.expert_id=$1)
       ORDER BY j.created_at DESC`,
          [uid, admin],
        );
        // Count actual replies only. A declined private invitation also has a thread.
        if (admin) {
          const open = mine.filter(j => j.scope === "market" && !j.result);
          if (open.length) {
            const counts = await many(
              `SELECT job_id, count(DISTINCT thread_id)::int AS replies
                FROM palata_pilot_events
                WHERE action='reply' AND job_id=ANY($1::uuid[])
                GROUP BY job_id`,
              [open.map(j => j.id)],
            );
            const byJob = new Map(counts.map(row => [row.job_id, row.replies]));
            for (const j of open) j.reply_count = byJob.get(j.id) ?? 0;
          }
        }
        const threads = await many(
          threadSQL +
            ` JOIN palata_pilot_jobs j ON j.id=t.job_id
         WHERE j.author_id=$1 OR t.expert_id=$1 ORDER BY t.created_at DESC`,
          [uid],
        );
        if (threads.length) {
          const info = await many(
            `SELECT p.user_id,p.experience_years,
           (SELECT round(avg(score),1) FROM palata_pilot_stars WHERE as_expert AND recipient=p.user_id) AS stars,
           (SELECT count(*)::int FROM palata_pilot_stars WHERE as_expert AND recipient=p.user_id) AS votes
           FROM palata_expert_profiles p WHERE p.user_id=ANY($1::uuid[])`,
            [threads.map((t) => t.expert_id)],
          );
          for (const t of threads) {
            const p = info.find((p) => p.user_id === t.expert_id);
            if (p) {
              t.years = p.experience_years;
              t.stars = p.stars;
              t.votes = p.votes;
            }
          }
        }
        const rated = await many(
          "SELECT thread_id FROM palata_pilot_stars WHERE reviewer=$1",
          [uid],
        );
        const market = can
          ? (
              await many(
                activeSQL +
                  ` WHERE j.scope='market' AND w.id IS NULL AND j.author_id<>$1
       AND NOT EXISTS(SELECT 1 FROM palata_pilot_threads t WHERE t.job_id=j.id AND t.expert_id=$1)
       AND j.directions && $2::uuid[] ORDER BY j.created_at DESC`,
                [uid, profile.directions],
              )
            ).filter((j) => fits(profile, j))
          : [];
        const people =
          admin || can
            ? await many(
                `SELECT cards.*,s.rating,s.reviews,s.comments,coalesce(d.completed,0) AS completed FROM (` +
                  profileSQL +
                  `) cards
       LEFT JOIN (SELECT recipient,round(avg(score),1) AS rating,count(*)::int AS reviews,
         (array_agg(feedback ORDER BY created_at DESC) FILTER(WHERE feedback<>''))[1:3] AS comments
         FROM palata_pilot_stars WHERE as_expert GROUP BY recipient) s ON s.recipient=cards.user_id
       LEFT JOIN (SELECT expert_id,count(*)::int AS completed FROM palata_pilot_threads WHERE state='done' GROUP BY expert_id) d
         ON d.expert_id=cards.user_id JOIN palata_users active_user ON active_user.id=cards.user_id AND active_user.is_active AND active_user.role='expert' ORDER BY s.rating DESC NULLS LAST,number`,
              )
            : [];
        if (admin) {
          const details = new Map((await many("SELECT user_id,education,bio,centrsudexpert_registry_number FROM palata_expert_profiles")).map(r=>[r.user_id,r]));
          for(const person of people) {
            const info=details.get(person.user_id);
            person.education=info?.education;
            person.bio=info?.bio; person.sro_number=info?.centrsudexpert_registry_number;
          }
          const staffList = new Map(
            (
              await many(
                "SELECT id,full_name FROM palata_users WHERE role IN ('admin','expert')",
              )
            ).map((u) => [u.id, u.full_name]),
          );
          for (const person of people)
            person.internal_name = staffList.get(person.user_id);
          const caseMap = new Map(
            (
              await many(
                "SELECT job_id,owner_id,candidates,stage,note FROM palata_pilot_cases",
              )
            ).map((r) => [
              r.job_id,
              {
                owner: staffList.get(r.owner_id),
                candidates: r.candidates.map(String),
                stage: r.stage,
                note: r.note,
              },
            ]),
          );
          for (const j of mine) j.coordination = caseMap.get(j.id);
        }
        // Incomplete registrations are visible only to administrators.
        const incomplete = admin ? await many(`SELECT u.full_name AS internal_name,
          coalesce(e.directions,'{}'::uuid[]) AS directions,
          ARRAY(SELECT region_id FROM palata_expert_regions WHERE expert_id=u.id) AS regions
          FROM palata_users u LEFT JOIN palata_pilot_eligible e ON e.id=u.id
          WHERE u.role='expert' AND u.is_active AND NOT EXISTS
          (SELECT 1 FROM palata_pilot_profiles p WHERE p.user_id=u.id)
          ORDER BY u.full_name,u.id`) : undefined;
        const cards = people
          .filter(
            (p) =>
              admin ||
              (p.user_id !== uid &&
                eligible(p, period) &&
                p.accepts_requests &&
                p.formats.length),
          )
          .map((p) => publicExpert(p, admin));
        const cert = expert
          ? !!(await one("SELECT id FROM palata_pilot_eligible WHERE id=$1", [
              uid,
            ]))
          : false;
        return res.json({
          role,
          period,
          cert,
          can,
          mayCreate,
          customerDraft: role==="customer" ? (await one("SELECT data,revision FROM public.palata_customer_drafts WHERE user_id=$1",[uid])) || null : undefined,
          account: expert ? {...await ownProfile(one,many,uid),...await draftState(one,uid)} : undefined,
          profile: profile ? publicExpert(profile, true) : null,
          directions: await dirs(),
          regions: await regions(),
          cards,
          incomplete,
          jobs: mine.map((j) => publicJob(j, uid, admin)),
          market: market.map((j) => publicJob(j, uid, false)),
          threads: threads.map(({ expert_id, ...t }) => ({
            ...t,
            rated: rated.some((r) => r.thread_id === t.id),
          })),
        });
      }
      async function change() {
        const a = b.action;
        if(a==="customerDraft"){
          need(role==="customer" && mayCreate);
          const x=b.data;
          need(x && ["exam","corporate","review"].includes(x.kind) && uuid(x.nonce)
            && ["market","closed"].includes(x.scope) && typeof x.travel==="boolean"
            && Array.isArray(x.ids) && x.ids.length<=200 && x.ids.every(id=>uuid(id))
            && [x.summary,x.region,x.budget,x.due,x.other??""].every(t=>typeof t==="string" && t.length<=2000)
            && (b.revision===null || uuid(b.revision)), "Проверьте поля черновика",400);
          const {kind,nonce,scope,travel,ids,summary,region,budget,due,other}=x;
          const data=JSON.stringify({kind,nonce,scope,travel,ids,summary,region,budget,due,other});
          const saved=b.revision===null
            ? await one("INSERT INTO public.palata_customer_drafts(user_id,data) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING revision",[uid,data])
            : await one("UPDATE public.palata_customer_drafts SET data=$2,revision=gen_random_uuid(),updated_at=now() WHERE user_id=$1 AND revision=$3 RETURNING revision",[uid,data,b.revision]);
          need(saved,"Черновик изменён в другой вкладке. Скопируйте свой текст и обновите страницу.",409);
          return saved;
        }
        if (a === "completeNotifications") {
          need(expert && profile);
          const selected=mailSelection(b.emailTopics);
          await many("INSERT INTO pse_preferences(recipient,fallback,email_topics) VALUES($1,$2,$3) ON CONFLICT(recipient) DO UPDATE SET fallback=excluded.fallback,email_topics=excluded.email_topics",[uid,selected.includes("invite"),selected]);
          await many("UPDATE palata_pilot_profiles SET participation=participation - 'notificationsPending' WHERE user_id=$1",[uid]);
          return {};
        }
        if (a === "draft") {
          need(expert);
          need(validDraft(b.data) && (b.revision===null||uuid(b.revision)),"Проверьте поля черновика",400);
          need((await draftState(one,uid)).draftEnabled,"Автосохранение пока недоступно",503);
          return {revision:await writeDraft(one,uid,b.revision,b.data)};
        }
        if (a === "account") {
          need(expert);
          const answers = cleanParticipation(b.participation);
          need(answers.goals.length && (!answers.goals.includes("workOnly") || answers.goals.length === 1), "Укажите, что вам интересно на площадке", 400);
          need(Array.isArray(b.contributions) && answers.declined === !(b.contributions.length || answers.committee.length), "Выберите формат участия или отметьте, что пока не готовы", 400);
          need(
            validList(b.formats, formats) &&
              // Preserve a legacy response without treating it as willingness
              // to share documents with the library.
              validList(
                b.contributions,
                profile?.contributions?.includes("Разбор практики")
                  ? [...contributions, "Разбор практики"]
                  : contributions,
              ),
            "Выберите форматы участия",
            400,
          );
          if (!profile || profile.participation?.notificationsPending) answers.notificationsPending=true;
          if (b.shareCredentials===true) {
            const person=await one("SELECT full_name FROM palata_users WHERE id=$1",[uid]);
            const surname=person.full_name.trim().split(/\s+/)[0].toLowerCase();
            checkCredentials(answers,surname);
            answers.shareCredentials=true;
          }
          const ds=await draftState(one,uid);
          if(ds.draftEnabled){
            need(b.draftRevision===ds.draftRevision || (b.draftRevision===undefined && !ds.draft),"Анкета изменилась. Скопируйте свои изменения и обновите страницу.",409);
          }
          const saved = await saveAccount({uid,b,one,many,validateDirections,regions});
          if(!profile?.sro && typeof b.sroClaim==="boolean") {
            const number=b.sroClaim ? field(b.sroNumber,80,1,true) : null;
            await many("UPDATE palata_expert_profiles SET centrsudexpert_registry_number=$2 WHERE user_id=$1",[uid,number]);
          }
          await many("UPDATE palata_pilot_profiles SET topics=$2,contributions=$3,participation=$4::jsonb WHERE user_id=$1",
            [uid,field(b.topics,800,0,true,"Темы выступлений"),[...new Set(b.contributions)],JSON.stringify(answers)]);
          if(ds.draftEnabled) saved.revision=await writeDraft(one,uid,ds.draftRevision,null);
          return saved;
        }
        if (a === "sro") {
          need(admin && typeof b.confirmed === "boolean");
          const p = await byNumber(b.number);
          await many(
            "UPDATE palata_pilot_profiles SET sro_checked_at=CASE WHEN $1 THEN now() ELSE NULL END,sro_checked_by=$2 WHERE user_id=$3",
            [b.confirmed, uid, p.user_id],
          );
          return {};
        }
        if (a === "create") {
          need(mayCreate);
          need(uuid(b.nonce), "Повторите отправку", 400);
          const prior = await one(
            "SELECT id FROM palata_pilot_jobs WHERE author_id=$1 AND nonce=$2",
            [uid, b.nonce],
          );
          if (prior) return prior;
          const choices = admin
            ? ["exam", "review", "court", "corporate"]
            : expert
              ? ["transfer", "review", "joint"]
              : ["exam", "review", "corporate"];
          need(choices.includes(b.kind), "Выберите вид работы", 400);
          const directions = await validateDirections(b.directions);
          const region = b.region_id || null;
          if (region)
            need(
              (await regions()).some((r) => r.id === region && r.name !== "Вся Россия"),
              "Укажите конкретный регион выезда",
              400,
            );
          if (b.due || b.budget != null)
            checkOffer(b.budget ?? 0, b.due || period.today, period.today);
          const summary = field(b.summary, 2000, 12);
          const other = otherDirection(b.other_direction);
          const source = admin ? "chamber" : expert ? "expert" : "external";
          const scoped =
            ["court", "corporate"].includes(b.kind) || !directions.length;
          need(
            !scoped || !b.target,
            "Для приглашения укажите направление",
            400,
          );
          const scope = scoped ? "closed" : b.target ? "direct" : b.scope;
          const allowMarket =
            b.scope === "market" &&
            !b.target &&
            !["court", "corporate"].includes(b.kind);
          need(
            ["direct", "market", "closed"].includes(scope) &&
              (!b.target ? scope !== "direct" : true),
          );
          let original = null;
          if (b.parent) {
            need(uuid(b.parent) && expert);
            original = await one(
              `SELECT j.id,t.expert_id FROM palata_pilot_jobs j LEFT JOIN palata_pilot_threads t
              ON t.job_id=j.id AND t.opened_at IS NOT NULL WHERE j.id=$1 AND (j.author_id=$2 OR t.expert_id=$2)`,
              [b.parent, uid],
            );
            need(original);
          }
          const reviewAuthor =
            b.kind === "review" ? original?.expert_id || null : null;
          const target = b.target ? await byNumber(b.target) : null;
          const job = {
            author_id: uid,
            kind: b.kind,
            directions,
            region_id: region,
            source,
            review_author: reviewAuthor,
          };
          if (target)
            need(
              eligible(target, period) && fits(target, job),
              "Адресат не подходит по специализации, формату или доступности",
              409,
            );
          const j = await one(
            `INSERT INTO palata_pilot_jobs(author_id,source,kind,scope,target_id,parent_id,directions,region_id,summary,budget,due,nonce,review_author,allow_market,other_direction)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT(author_id,nonce) DO NOTHING RETURNING id`,
            [
              uid,
              source,
              b.kind,
              scope,
              target?.user_id || null,
              original?.id || null,
              directions,
              region,
              summary,
              b.budget ?? null,
              b.due || null,
              b.nonce,
              reviewAuthor,
              allowMarket,
              other,
            ],
          );
          if (!j)
            return one(
              "SELECT id FROM palata_pilot_jobs WHERE author_id=$1 AND nonce=$2",
              [uid, b.nonce],
            );
          await event(j.id, null, "create");
          if (target) {
            const t = await one(
              "INSERT INTO palata_pilot_threads(job_id,expert_id) VALUES ($1,$2) RETURNING id",
              [j.id, target.user_id],
            );
            await event(j.id, t.id, "invite");
          }
          return j;
        }
        need(uuid(b.job));
        const j = await one(activeSQL + " WHERE j.id=$1 FOR UPDATE OF j", [
          b.job,
        ]);
        need(j);
        const author = j.author_id === uid;
        if (a === "coordinate") {
          need(admin && j.scope === "closed");
          need(
            ["selection", "approval", "answered", "closed"].includes(b.stage) &&
              Array.isArray(b.candidates) &&
              b.candidates.length <= 50,
            "Проверьте список и этап",
            400,
          );
          for (const n of b.candidates) {
            const p = await byNumber(n);
            need(
              eligible(p, period) &&
                p.accepts_requests &&
                p.formats.includes("chamber") &&
                (!j.directions.length ||
                  j.directions.some((d) => p.directions.includes(d))),
              "Проверьте специализацию и доступность кандидата",
              409,
            );
          }
          await many(
            `INSERT INTO palata_pilot_cases(job_id,owner_id,candidates,stage,note) VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT(job_id) DO UPDATE SET owner_id=excluded.owner_id,candidates=excluded.candidates,stage=excluded.stage,note=excluded.note,updated_at=now()`,
            [j.id, uid, b.candidates, b.stage, field(b.note, 600, 0)],
          );
          await event(j.id, null, a, b.stage);
          return {};
        }
        if (a === "publish") {
          need(
            (admin || (author && mayCreate)) &&
              !j.result &&
              !["court", "corporate"].includes(j.kind),
          );
          need(
            j.scope === "closed" ||
              (author &&
                j.scope === "direct" &&
                !(await one(
                  "SELECT id FROM palata_pilot_threads WHERE job_id=$1 AND state<>'declined'",
                  [j.id],
                ))),
          );
          need(
            author || (!j.directions.length && j.allow_market),
            "Личное предложение может открыть только его автор",
          );
          const ids = j.directions.length
            ? j.directions
            : await validateDirections(b.directions);
          need(ids.length, "Укажите направление", 400);
          await many(
            "UPDATE palata_pilot_jobs SET scope='market',directions=$1,target_id=NULL WHERE id=$2",
            [ids, j.id],
          );
          await event(j.id, null, a);
          return {};
        }
        if (a === "reply") {
          need(can && j.scope === "market" && !j.result && fits(profile, j));
          if (j.kind === "review")
            need(
              b.independent === true,
              "Подтвердите независимость рецензента",
              400,
            );
          const t = await one(
            "INSERT INTO palata_pilot_threads(job_id,expert_id) VALUES ($1,$2) ON CONFLICT(job_id,expert_id) DO NOTHING RETURNING id",
            [j.id, uid],
          );
          if (t) await event(j.id, t.id, "reply");
          return t || {};
        }
        need(uuid(b.thread));
        const t = await one(
          threadSQL + " WHERE t.job_id=$1 AND t.id=$2 FOR UPDATE OF t",
          [j.id, b.thread],
        );
        need(t && (author || uid === t.expert_id));
        if (a === "rate") {
          need(
            t.state === "done" &&
              Number.isInteger(b.score) &&
              b.score >= 1 &&
              b.score <= 5,
          );
          const saved = await one(
            `INSERT INTO palata_pilot_stars(thread_id,reviewer,recipient,as_expert,score,feedback)
          VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING thread_id`,
            [
              t.id,
              uid,
              author ? t.expert_id : j.author_id,
              author,
              b.score,
              field(b.text, 350, 0),
            ],
          );
          need(saved, "Вы уже оценили эту работу", 409);
          return {};
        }
        need(
          ["talk", "active", "delivered"].includes(t.state),
          "Этот диалог закрыт",
          409,
        );
        if (t.state === "talk" && a !== "decline") {
          need(!j.result);
          const recipient = await one(profileSQL + " WHERE p.user_id=$1", [
            t.expert_id,
          ]);
          need(
            eligible(recipient, period) && fits(recipient, j),
            "Проверьте доступность исполнителя",
            409,
          );
          if (j.source === "expert")
            need(
              eligible(
                await one(profileSQL + " WHERE p.user_id=$1", [j.author_id]),
                period,
              ),
              "Автор пока недоступен",
              409,
            );
        }
        if (a === "message") {
          await event(j.id, t.id, a, field(b.text, 1500, 1, !!t.opened_at));
          return {};
        }
        if (j.kind === "review" && !author && a === "confirm")
          need(
            b.independent === true,
            "Подтвердите, что вы не автор заключения",
            400,
          );
        const n = nextThread(t, author, b, period.today);
        const open = !t.opened_at && n.state === "active";
        await many(
          `UPDATE palata_pilot_threads SET state=$1,price=$2,due=$3,revision=$4,author_ok=$5,expert_ok=$6,
        opened_at=CASE WHEN $7 THEN now() ELSE opened_at END WHERE id=$8`,
          [
            n.state,
            n.price,
            n.due,
            n.revision,
            n.author_ok,
            n.expert_ok,
            open,
            t.id,
          ],
        );
        const reason = ["revise", "decline", "cancel"].includes(a)
          ? field(b.text, 400)
          : "";
        await event(
          j.id,
          t.id,
          a,
          a === "offer" ? n.price + " ₽ · " + n.due : reason,
        );
        if (open) {
          await many(
            "UPDATE palata_pilot_threads SET state='declined' WHERE job_id=$1 AND id<>$2 AND state='talk'",
            [j.id, t.id],
          );
          await event(j.id, t.id, "open");
        }
        return {};
      }
      const result = await change();
      if(role==="customer" && b.action==="create" && uuid(b.customerRevision))
        await many("DELETE FROM public.palata_customer_drafts WHERE user_id=$1 AND revision=$2 AND data->>'nonce'=$3",[uid,b.customerRevision,b.nonce]);
      await many("COMMIT");
      res.json(result);
    } catch (e) {
      if (write) await many("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }
  router.get("/", handle);
  router.get("/report", handle);
  router.get("/thread/:thread", handle);
  router.post("/", handle);
  router.use((err, _req, res, _next) => {
    if (err instanceof PilotError)
      return res.status(err.status).json({ error: err.message });
    console.error("[pilot]", err.code || err.name);
    return res
      .status(500)
      .json({ error: "Операция не выполнена. Повторите позднее." });
  });
  return router;
}
