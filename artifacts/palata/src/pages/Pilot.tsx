import React, { useEffect, useState, useRef } from "react";
import { useAuth } from "@/lib/useAuth";
import { getToken, palataFetch } from "@/lib/authClient";
import {
  ArrowRight,
  Search,
  MessagesSquare,
  ClipboardList,
  Users,

  UserRound,
  ChevronLeft,
  RefreshCw,
  Plus,
  LockKeyhole,
  MapPin,
} from "lucide-react";
import "./Pilot.css";
import { Notifications } from "./PilotNotifications";
import { ExpertProfile, OtherDirection, type Account } from "./ExpertProfile";
import { Messages, Upcoming, composeFor } from "./PseMessages";

import { call, notify, type Notice } from "@/components/PseBell";
import {

  answerRows,
  CoordinatorAnswers,
  SurveyFilter,
  matchesSurvey,
  type Answers,
} from "./Participation";

type Option = { id: string; name: string };
type Card = {
  missing?: boolean; education?: string; bio?: string;
  qualifications?: {degree:string;docs:string;honors:string}; sro_number?:string;
  internal_name?: string;
  number: string;
  directions: string[] | null;
  regions: string[] | null;
  nationwide: boolean;
  experience_years: number | null;
  sro: boolean;
  formats: string[];
  remote: boolean;
  business_trip_ready: boolean;
  accepts_requests: boolean;
  rating: string | null;
  reviews: number;
  comments: string[] | null;
  completed: number;
  topics?: string;
  participation?: Answers;
  contributions?: string[];
  other_direction?: string;
  extra_directions?: string[];
};
type Job = {
  reply_count?: number;
  allow_market: boolean;
  coordination?: {
    owner: string;
    candidates: string[];
    note: string;
    stage: string;
  };
  id: string;
  own: boolean;
  directions: string[];
  region_id: string | null;
  summary: string;
  other_direction?: string;
  kind: string;
  source: string;
  scope: string;
  result: string | null;
  due: string | null;
  budget: number | null;
  target_no: string | null;
  parent_id: string | null;
};
type Thread = {
  years: number | null;
  stars: string | null;
  votes: number;
  id: string;
  job_id: string;
  state: string;
  price: number | null;
  due: string | null;
  revision: number;
  author_ok: boolean;
  expert_ok: boolean;
  opened_at: string | null;
  number: string;
  rated: boolean;
};
type Period = {
  today: string;
  start: string | null;
  end: string | null;
  phase: string;
};
type RequestDraft={revision:string;data:{kind:string;nonce:string;scope:string;travel:boolean;ids:string[];summary:string;region:string;budget:string;due:string;other:string|null}};
type Data = {
  customerDraft?: RequestDraft|null;
  role: string;
  can: boolean;
  cert: boolean;
  mayCreate: boolean;
  profile: Card | null;
  account?: Account;
  period: Period;
  directions: Option[];
  regions: Option[];
  jobs: Job[];
  threads: Thread[];
  market: Job[];
  cards: Card[];
  incomplete?: Pick<Card,"internal_name"|"directions"|"regions">[];
};
type Chat = {
  events: {
    id: number;
    action: string;
    mine: boolean;
    body: string;
    created_at: string;
  }[];
  contact: null | { phone: string; full_name: string; email: string };
};
type Payload = Record<string, unknown>;
type Send = (
  body: Payload,
  after?: (value: { id?: string }) => void,
) => Promise<void>;
const kinds: Record<string, string> = {
  exam: "Экспертиза",
  transfer: "Передача заказа",
  joint: "Совместная работа",
  review: "Рецензия",
  corporate: "Корпоративный проект",
  court: "Запрос суда",
};
const states: Record<string, string> = {
  talk: "Обсуждение",
  active: "В работе",
  delivered: "На приёмке",
  done: "Завершено",
  cancelled: "Отменено",
  declined: "Отказ",
};
const verbs: Record<string, string> = {
  message: "",
  invite: "Личное приглашение",
  reply: "Отклик",
  offer: "Предложены условия",
  confirm: "Условия подтверждены",
  open: "Сотрудничество подтверждено",
  decline: "Отказ",
  cancel: "Отмена",
  deliver: "Работа сдана",
  finish: "Результат принят",
  revise: "Нужна доработка",
};
const sources: Record<string, string> = {
  external: "Заказчик",
  expert: "Коллега",
  chamber: "ПСЭ",
};
const modes: Record<string, string> = {
  complex: "Участвую в комплексных исследованиях",
  exam: "Беру заказы",
  joint: "Готов быть соисполнителем",
  review: "Выполняю рецензии",
  chamber: "Беру проекты ПСЭ",
};
const fmt = (v: string | null) =>
  v ? v.slice(0, 10).split("-").reverse().join(".") : "";
const cash = (n: number | null) =>
  n == null ? "По договорённости" : n.toLocaleString("ru-RU") + " ₽";
const names = (all: Option[], ids: string[] | null) =>
  all
    .filter((d) => ids?.includes(d.id))
    .map((d) => d.name)
    .join(" · ");
const options = (all: Option[]) =>
  all.map((d) => (
    <option key={d.id} value={d.id}>
      {d.name}
    </option>
  ));
const toggle = (list: string[], v: string) =>
  list.includes(v) ? list.filter((x) => x !== v) : [...list, v];
const short = (id: string) => id.slice(0, 8).toUpperCase();
async function request<T>(path = "", data?: Payload): Promise<T> {
  const token = getToken();
  const res = await palataFetch("/api/palata/pilot" + path, {
    method: data ? "POST" : "GET",
    headers: {
      ...(token ? { Authorization: "Bearer " + token } : {}),
      "Content-Type": "application/json",
    },
    body: data ? JSON.stringify(data) : undefined,
    ...(data?.action==="draft" || data?.action==="customerDraft"?{keepalive:true,signal:AbortSignal.timeout(12000)}:{}),
  });
  const result = await res.json().catch(() => null);
  if (!res.ok || !result)
    throw new Error(
      result?.error || "Нет связи с площадкой. Попробуйте снова.",
    );
  return result;
}
function Checks({
  list,
  ids,
  set,
}: {
  list: Option[];
  ids: string[];
  set: (v: string[]) => void;
}) {
  return (
    <div className="pc-checks">
      {list.map((o) => (
        <label key={o.id}>
          <input
            type="checkbox"
            checked={ids.includes(o.id)}
            onChange={() => set(toggle(ids, o.id))}
          />
          {o.name}
        </label>
      ))}
    </div>
  );
}
function Directions({
  list,
  ids,
  set,
  personal = false,
  allowed,
}: {
  list: Option[];
  ids: string[];
  set: (v: string[]) => void;
  personal?: boolean;
  allowed?: string[];
}) {
  const [query, setQuery] = useState("");
  const normalized = (s: string) =>
    s
      .toLocaleLowerCase("ru")
      .replaceAll("ё", "е")
      .replace(/[-‐‑–]/g, " ");
  const matches = list.filter((o) =>
    normalized(query)
      .trim()
      .split(/\s+/)
      .every((part) => normalized(o.name).includes(part)),
  );
  return (
    <div className="ps-directions">
      <div className="pc-row">
        <input
          type="search"
          className="pc-grow"
          aria-label="Поиск направления"
          placeholder="Найти вид экспертизы"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <span>
          {query
            ? "Найдено " + matches.length + " из " + list.length
            : "Всего направлений " + list.length}{" "}
          · Выбрано {ids.length}
        </span>
      </div>
      {personal && (
        <p>
          Для личного предложения доступны подтверждённые направления выбранного
          эксперта.
        </p>
      )}
      {ids.length > 0 && (
        <div>
          {list
            .filter((o) => ids.includes(o.id))
            .map((o) => (
              <button
                type="button"
                key={o.id}
                className="ps-picked"
                aria-label={"Убрать " + o.name}
                onClick={() => set(toggle(ids, o.id))}
              >
                {o.name} ×
              </button>
            ))}
        </div>
      )}
      {matches.length ? (
        <div className="pc-checks">
          {matches.map((o) => (
            <label key={o.id}>
              <input
                type="checkbox"
                checked={ids.includes(o.id)}
                disabled={personal && !allowed?.includes(o.id)}
                onChange={() => set(toggle(ids, o.id))}
              />
              {o.name}
            </label>
          ))}
        </div>
      ) : (
        <p>
          Совпадений нет. Попробуйте часть названия или укажите задачу в
          описании.
        </p>
      )}
      {query && (
        <button type="button" onClick={() => setQuery("")}>
          Показать все направления
        </button>
      )}
    </div>
  );
}
function Composer({
  onDraft,
  d,
  send,
  initial,
  target,
  parent,
}: {
  d: Data;
  send: Send;
  onDraft:(value:RequestDraft)=>void;
  initial: string;
  target?: Card;
  parent?: string;
}) {
  const privateForm=d.role==="customer"&&!target&&!parent;
  const [seed]=useState(()=>privateForm?d.customerDraft:null);
  const saved=seed?.data;
  const [other, setOther] = useState<string | null>(saved?.other??null);
  const [kind, setKind] = useState(saved?.kind??initial),
    [ids, setIds] = useState<string[]>(saved?.ids??[]),
    [scope, setScope] = useState(saved?.scope??"market");
  const [travel, setTravel] = useState(saved?.travel??false),
    [nonce] = useState(() => saved?.nonce??crypto.randomUUID());
  const form=useRef<HTMLFormElement>(null);
  const revision=useRef(seed?.revision??null);
  const timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const dirty=useRef(false);
  const queue=useRef(Promise.resolve(true));
  const [status,say]=useState(saved?"Черновик восстановлен":"Черновик сохранится автоматически. Его видите только вы.");
  const [tick,changed]=useState(0);
  const flush=useRef(()=>Promise.resolve(true));
  flush.current=()=>{
    clearTimeout(timer.current);
    if(!privateForm||!dirty.current||!form.current)return queue.current;
    dirty.current=false;
    const f=new FormData(form.current);
    const data={kind,nonce,other,travel,ids,scope,summary:String(f.get("summary")||""),budget:String(f.get("budget")||""),due:String(f.get("due")||""),region:String(f.get("region")||"")};
    queue.current=queue.current.then(async()=>{
      try{
        const result=await request<{revision:string}>("",{action:"customerDraft",data,revision:revision.current});
        if(!result.revision)throw Error("Не удалось сохранить черновик");
        revision.current=result.revision;
        onDraft({data,revision:result.revision});
        if(!dirty.current)say("Черновик сохранён. Его видите только вы.");
        return true;
      }catch(e){dirty.current=true;say("Черновик не сохранён. "+(e as Error).message);return false;}
    });
    return queue.current;
  };
  const first=useRef(true);
  useEffect(()=>{
    if(!privateForm)return;
    if(first.current){first.current=false;return;}
    dirty.current=true;
    say("Сохраняем черновик…");
    clearTimeout(timer.current);
    timer.current=setTimeout(()=>void flush.current(),550);
  },[tick,kind,scope,ids,travel,other]);
  useEffect(()=>{
    const leave=()=>{void flush.current();};
    window.addEventListener("pagehide",leave);
    return ()=>{window.removeEventListener("pagehide",leave);leave();};
  },[]);
  const special = kind === "corporate" || kind === "court";
  const choices =
    d.role === "expert"
      ? ["transfer", "joint", "review"]
      : d.role === "admin"
        ? ["exam", "review", "corporate", "court"]
        : ["exam", "review", "corporate"];
  const list = d.directions;
  return (
    <section className="pse-compose">
      <h2><i className="pse-icon ico-doc" />
        {target
          ? "Предложить работу эксперту № " + target.number
          : "Новое обращение"}
      </h2>
      {parent && (
        <p>
          Связано с работой № {short(parent)}. Её материалы остаются в исходном
          заказе.
        </p>
      )}
      <form ref={form} onChange={()=>changed(n=>n+1)}
        onSubmit={async(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          if(privateForm && !(await flush.current()))return;
          void send({
            action: "create",
            customerRevision:revision.current,
            nonce,
            kind,
            summary: f.get("summary"),
            budget: f.get("budget") ? Number(f.get("budget")) : null,
            due: f.get("due") || null,
            directions: ids,
            other_direction: other?.trim() || "",
            region_id: f.get("region"),
            target: target?.number,
            scope,
            parent,
          });
        }}
      >
        <label>
          Вид работы
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            {choices.map((k) => (
              <option key={k} value={k}>
                {kinds[k]}
              </option>
            ))}
          </select>
        </label>
        <label>
          {kind === "review"
            ? "Что нужно проверить и каков объём заключения?"
            : kind === "joint"
              ? "Какую часть работы нужно выполнить?"
              : "Описание задачи"}
          <textarea
            name="summary" defaultValue={saved?.summary}
            minLength={12}
            maxLength={2000}
            required
            placeholder="Опишите вопросы и материалы без ФИО, контактов и реквизитов дела"
          />
        </label>
        <h3>Виды экспертиз</h3>
        <p>
          {target
            ? "Укажите специальность адресата."
            : "Выберите одно или несколько направлений. Если сомневаетесь, оставьте поле пустым. Координатор поможет с выбором."}
        </p>
        <Directions
          list={list}
          ids={ids}
          set={setIds}
          personal={!!target}
          allowed={target?.directions ?? []}
        />
        <OtherDirection value={other} set={setOther} />
        {target && other !== null && (
          <p>
            Для личного предложения выберите также подтверждённое направление
            эксперта.
          </p>
        )}
        <label>
          <input
            type="checkbox"
            checked={travel}
            onChange={() => setTravel(!travel)}
          />
          Нужен выезд
        </label>
        {travel && (
          <label>
            Регион выезда
            <select name="region" defaultValue={saved?.region} required>
              <option value="">Выберите регион</option>
              {options(d.regions.filter((r) => r.name !== "Вся Россия"))}
            </select>
          </label>
        )}
        <div className="pc-grid">
          <label>
            Бюджет, ₽
            <input
              type="number"
              name="budget" defaultValue={saved?.budget}
              min={0}
              max={2000000000}
              placeholder="По договорённости"
            />
          </label>
          <label>
            Желаемый срок сдачи
            <input type="date" min={d.period.today} name="due" defaultValue={saved?.due} />
          </label>
        </div>
        {!special && !ids.length && !target && (
          <label>
            <input
              type="checkbox"
              checked={scope === "market"}
              onChange={(e) => setScope(e.target.checked ? "market" : "closed")}
            />
            Разрешаю координатору ПСЭ опубликовать мою заявку на бирже заказов
            после уточнения вида экспертизы.
          </label>
        )}
        {target ? (
          <p>
            Приглашение получит выбранный эксперт. На бирже заказов оно не появится.
          </p>
        ) : special || !ids.length ? (
          <p>
            {special || scope === "closed"
              ? "Заявку получит координатор ПСЭ. Она останется вне биржи заказов."
              : "Сначала заявку получит координатор ПСЭ. После публикации её увидят в своих кабинетах эксперты подходящего профиля."}
          </p>
        ) : (
          <label>
            Размещение
            <select value={scope} onChange={(e) => setScope(e.target.value)}>
              <option value="market">Биржа заказов · подходящим экспертам</option>
              <option value="closed">Только координатору ПСЭ</option>
            </select>
          </label>
        )}
        {privateForm && <div><p role="status">{status}</p><button type="button" onClick={()=>{dirty.current=true;void flush.current();}}>Сохранить черновик</button></div>}
        <button className="primary" disabled={!!target && !ids.length}>
          {target
            ? "Отправить приглашение"
            : special || !ids.length || scope === "closed"
              ? "Передать координатору"
              : "Опубликовать на бирже заказов"}
        </button>
      </form>
    </section>
  );
}
function stage(c:Card){
  return c.missing ? "Без анкеты" : c.participation?.notificationsPending ? "Остались уведомления" : "Настройка завершена";
}
async function exportDirectory(cards: Card[],d:Data) {
  if(d.role!=="admin" || !cards.length) return;
  const x=await import("xlsx");
  const lines=cards.map(c=>[
    c.internal_name||"",c.missing?"":c.number,stage(c),
    names(d.directions,c.directions),names(d.regions,c.regions),
    c.sro?"Подтверждено":c.sro_number?"На проверке":"",c.experience_years??"",
    c.rating??"", c.other_direction||"",names(d.directions,c.extra_directions||[]),
    ...answerRows(c).map(([,value])=>value||"")
  ]);
  const headers=["ФИО","Номер карточки","Этап","Направления","Регионы","Участие в СРО «ЦСЭ»","Стаж","Рейтинг","Другое","Дополнительные направления",...answerRows(cards[0]).map(([label])=>label)];
  const sheet=x.utils.aoa_to_sheet([headers,...lines]);
  sheet["!cols"]=headers.map((_,i)=>({wch:[38,16,29,45,32,21,12,12][i]||40}));
  sheet["!autofilter"]={ref:sheet["!ref"]!};
  const book=x.utils.book_new();
  x.utils.book_append_sheet(book,sheet,"Эксперты");
  x.writeFile(book,"Эксперты-"+d.period.today+".xlsx",{compression:true});
}
function Catalog({
  d,
  choose,
  send,
}: {
  d: Data;
  choose: (c: Card) => void;
  send: Send;
}) {
  const [dir, setDir] = useState(""),
    [reg, setReg] = useState(""),
    [format, setFormat] = useState(""),
    [topic, setTopic] = useState(""),
    [keyword, setKeyword] = useState(""),
    [rating, setRating] = useState(""),
    [exp, setExp] = useState(""),
    [sro, setSro] = useState(false);
  const admin = d.role === "admin";
  const nationwideId = d.regions.find((r) => r.name === "Вся Россия")?.id;
  const [phase,changePhase]=useState("");
  const [pendingCert,setPendingCert]=useState(false);
  const [query,search]=useState("");
  const [feedback,announce]=useState("");
  const unsaved:Card[]=admin?(d.incomplete??[]).map((u,i)=>({...u,missing:true,number:"missing"+i,
    nationwide:!!nationwideId&&!!u.regions?.includes(nationwideId),experience_years:null,sro:false,formats:[],remote:false,
    business_trip_ready:false,accepts_requests:false,rating:null,reviews:0,comments:null,completed:0})):[];
  const all=[...d.cards,...unsaved];
  const cards = all.filter(
    (c) =>
      (!admin || ((!pendingCert || !c.directions?.length) && (!phase || stage(c)===phase) &&
        ((c.internal_name||"")+" "+(c.missing?"":c.number)).toLocaleLowerCase("ru").includes(query.trim().toLocaleLowerCase("ru")))) &&
      (!dir || c.directions?.includes(dir)) &&
      (!reg || c.nationwide || c.regions?.includes(reg) ||
        (reg !== nationwideId && c.business_trip_ready)) &&
      (!format || c.formats.includes(format)) &&
      (!admin || matchesSurvey(c, topic, keyword)) &&
      (!rating || Number(c.rating) >= Number(rating)) &&
      (!exp || Number(c.experience_years) >= Number(exp)) &&
      (!sro || c.sro),
  );
  return (
    <>
      <section>
        <h2>{admin ? "База экспертов" : "Каталог коллег"}</h2>
        {admin && <>
          <p>Активные учётные записи экспертов. Выберите этап, чтобы увидеть, кто ещё заполняет профиль.</p>
          <div className="directory-stages">{["","Без анкеты","Остались уведомления","Настройка завершена"].map(t=>
            <button key={t} aria-pressed={phase===t} onClick={()=>changePhase(t)}>
             <strong>{t?all.filter(c=>stage(c)===t).length:all.length}</strong>{t||"Всего экспертов"}
            </button>)}</div>
          <label><input type="checkbox" checked={pendingCert} onChange={e=>setPendingCert(e.target.checked)}/> Без подтверждённого направления · {all.filter(c=>!c.directions?.length).length}</label>
          <input aria-label="ФИО или номер карточки" type="search" placeholder="ФИО или номер карточки" value={query} onChange={e=>search(e.target.value)}/>
          <p>В Excel попадут ФИО и ответы отобранных участников. Поля телефона и почты в выгрузку не входят.</p>
          <button disabled={!cards.length} onClick={()=>{announce("");void exportDirectory(cards,d).then(()=>announce("Файл сформирован")).catch(()=>announce("Не удалось создать файл. Повторите попытку."))}}>Скачать Excel · {cards.length}</button>
          <span role="status">{feedback}</span>
        </>}
        <div className="pc-grid">
          <select
            aria-label="Специализация"
            value={dir}
            onChange={(e) => setDir(e.target.value)}
          >
            <option value="">Все направления</option>
            {options(d.directions)}
          </select>
          <select
            aria-label="Регион"
            value={reg}
            onChange={(e) => setReg(e.target.value)}
          >
            <option value="">Все регионы</option>
            {options(d.regions)}
          </select>
          <select
            aria-label="Вид работы"
            value={format}
            onChange={(e) => setFormat(e.target.value)}
          >
            <option value="">Все виды работы</option>
            {Object.entries(modes).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          {admin && (
            <>
              <SurveyFilter value={topic} set={setTopic} />
              <input
                type="search"
                aria-label="Поиск по ответам анкеты"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="Темы, опыт, пожелания"
              />
            </>
          )}
          <input
            aria-label="Стаж"
            type="number"
            min="0"
            placeholder="Стаж от, лет"
            value={exp}
            onChange={(e) => setExp(e.target.value)}
          />
          <input
            aria-label="Рейтинг"
            type="number"
            min="0"
            max="5"
            step="0.1"
            placeholder="Рейтинг от"
            value={rating}
            onChange={(e) => setRating(e.target.value)}
          />
          <label>
            <input
              type="checkbox"
              checked={sro}
              onChange={() => setSro(!sro)}
            />
            Участник СРО «ЦСЭ»
          </label>
        </div>
        <div className="pc-row">
          <span>Найдено {cards.length}</span>
          {admin && (
            <button
              disabled={!cards.some(c=>!c.missing)}
              onClick={() => composeFor(cards.filter(c=>!c.missing).map((c) => c.number))}
            >
              Пригласить выбранных
            </button>
          )}
          <button
            onClick={() => {
              setReg("");
              setDir("");
              setFormat("");
              setTopic("");
              setKeyword("");
              setExp("");
              setRating("");
              setSro(false); changePhase(""); search(""); announce("");
            }}
          >
            Сбросить фильтры
          </button>
        </div>
      </section>
      <div className="pc-grid">
        {admin && !cards.length && <p>По этим условиям никого не найдено. Измените фильтры.</p>}
        {cards.map((c) => c.missing ? (
          <section key={c.number}><span className="pc-tag">{stage(c)}</span>
          <h2>{c.internal_name}</h2><p>{names(d.directions,c.directions)||"Нет подтверждённых направлений"}</p>
          <p>{names(d.regions,c.regions)}</p><p>Анкета ещё не сохранена. Карточка для коллег не создана.</p></section>
        ) : (
          <section key={c.number}>
            <div className="pc-row">
              <h2>Эксперт № {c.number}</h2>
              {c.sro && <b>Участник СРО «ЦСЭ»</b>}
            </div>
            {admin && (
              <>
                <strong>{c.internal_name}</strong> <span className="pc-tag">{stage(c)}</span>
                {c.sro_number && <p>Номер в реестре СРО «ЦСЭ» · {c.sro_number} {c.sro?"":"· Требует проверки"}</p>}
                <button onClick={() => composeFor([c.number])}>
                  Написать лично
                </button>
              </>
            )}
            <p>
              {names(d.directions, c.directions) || "Направления на проверке"}
            </p>
            <p>
              <MapPin size={15} />{" "}
              {names(d.regions, c.regions) || "Регион не указан"}
              {c.business_trip_ready ? " · Выезды" : ""}
              {c.remote ? " · Дистанционно" : ""}
            </p>
            <p>
              {c.experience_years != null
                ? "Стаж в годах — " + c.experience_years
                : "Стаж не указан"}{" "}
              ·{" "}
              {c.rating
                ? "★ " + c.rating + " (" + c.reviews + ")"
                : "Пока нет оценок"}{" "}
              · Выполнено на площадке {c.completed || 0}
            </p>
            <div>
              {c.formats.map((m) => (
                <span className="pc-tag" key={m}>
                  {modes[m]}
                </span>
              ))}
            </div>
            {c.qualifications && (c.qualifications.degree || c.qualifications.docs || c.qualifications.honors) && <div style={{overflowWrap:"anywhere",whiteSpace:"pre-line"}}>
              {c.qualifications.degree && <p><b>{c.qualifications.degree}</b></p>}
              {c.qualifications.docs && <p>{c.qualifications.docs}</p>}
              {c.qualifications.honors && <p>{c.qualifications.honors}</p>}
            </div>}
            {c.comments?.map((v, i) => (
              <p key={i}>«{v}»</p>
            ))}
            {admin ? (
              <>
                {c.other_direction || c.extra_directions?.length ? (
                  <p>
                    <strong>Указано экспертом, без подтверждения</strong>
                    <br />
                    {[
                      names(d.directions, c.extra_directions ?? []),
                      c.other_direction,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                ) : null}
                <details><summary>Анкета и квалификация</summary><CoordinatorAnswers card={c} /></details>
                <button
                  onClick={() => {
                    if (
                      confirm(
                        "Изменить статус участника СРО «ЦСЭ» для эксперта № " +
                          c.number +
                          " после сверки с данными ПСЭ?",
                      )
                    )
                      void send({
                        action: "sro",
                        number: c.number,
                        confirmed: !c.sro,
                      });
                  }}
                >
                  {c.sro
                    ? "Снять статус участника СРО «ЦСЭ»"
                    : "Подтвердить участие в СРО «ЦСЭ»"}
                </button>
              </>
            ) : (
              <button className="primary" onClick={() => choose(c)}>
                Предложить работу <ArrowRight size={16} />
              </button>
            )}
          </section>
        ))}
      </div>
    </>
  );
}
function Conversation({
  t,
  j,
  send,
  today,
  update,
}: {
  t: Thread;
  j: Job;
  send: Send;
  today: string;
  update: () => void;
}) {
  const [chat, setChat] = useState<Chat>(),
    [text, setText] = useState(""),
    [independent, setIndependent] = useState(false),
    [score, setScore] = useState(0),
    [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [seq, setSeq] = useState(0);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let active = true;
    const read = () =>
      request<Chat>("/thread/" + t.id)
        .then((r) => {
          if (active) {
            setChat(r);
            setError("");
          }
        })
        .catch((e) => {
          if (active) setError(e.message);
        });
    void read();
    const timer = setInterval(() => {
      if (!document.hidden) void read();
    }, 9000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [t.id, t.state, t.revision, seq]);
  useEffect(() => {
    if (end.current) end.current.scrollTop = end.current.scrollHeight;
  }, [chat?.events.length]);
  const post = (action: string, extras: Payload = {}) =>
    send(
      {
        action,
        thread: t.id,
        job: j.id,
        revision: t.revision,
        independent,
        ...extras,
      },
      () => {
        if (action === "message") setText("");
        setSeq((x) => x + 1);
      },
    );
  const reason = (a: string) => {
    const text = prompt("Укажите причину без личных данных");
    if (text?.trim()) void post(a, { text });
  };
  const approved = j.own ? t.author_ok : t.expert_ok;
  return (
    <section>
      <div className="pc-row">
        <h2>{j.own ? "Эксперт № " + t.number : "Диалог с автором"}</h2>
        <b>{states[t.state]}</b>
      </div>
      {error && <p role="alert">{error}</p>}
      {j.own && (
        <p>
          {t.years != null ? "Стаж в годах — " + t.years + " · " : ""}
          {t.stars ? "★ " + t.stars + " (" + t.votes + ")" : "Пока нет оценок"}
        </p>
      )}
      {chat?.contact ? (
        <div className="pc-note">
          {chat.contact.full_name} · {chat.contact.phone} · {chat.contact.email}
        </div>
      ) : (
        <p>
          <LockKeyhole size={15} /> Контакты доступны только после взаимного
          подтверждения условий.
        </p>
      )}
      <div ref={end} className="pc-log">
        {chat?.events.map((e) => (
          <div className={e.mine ? "pc-me" : ""} key={e.id}>
            <small>
              {e.mine ? "Вы" : "Собеседник"} ·{" "}
              {new Date(e.created_at).toLocaleString("ru-RU", {
                day: "2-digit",
                month: "2-digit",
                hour: "2-digit",
                minute: "2-digit",
              })}
            </small>
            {verbs[e.action]} {e.body}
          </div>
        ))}
      </div>
      {["talk", "active", "delivered"].includes(t.state) && (
        <form
          className="pc-row"
          onSubmit={(e) => {
            e.preventDefault();
            void post("message", { text });
          }}
        >
          <input
            className="pc-grow"
            aria-label="Сообщение"
            maxLength={1500}
            placeholder="Написать сообщение"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <button className="primary" disabled={!text.trim()}>
            Отправить
          </button>
        </form>
      )}
      {t.price !== null && (
        <p>
          <strong>
            {cash(t.price)} · до {fmt(t.due)}
          </strong>
        </p>
      )}
      {t.state === "talk" && (
        <>
          <form
            key={t.revision}
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              void post("offer", {
                price: Number(f.get("price")),
                due: f.get("due"),
              });
            }}
          >
            <div className="pc-grid">
              <label>
                Стоимость, ₽
                <input
                  name="price"
                  type="number"
                  required
                  min="0"
                  max="2000000000"
                  defaultValue={t.price ?? j.budget ?? ""}
                />
              </label>
              <label>
                Срок сдачи
                <input
                  name="due"
                  type="date"
                  min={today}
                  required
                  defaultValue={t.due || j.due || ""}
                />
              </label>
            </div>
            <button>
              {t.price === null
                ? "Предложить условия"
                : "Изменить условия и сбросить подтверждения"}
            </button>
          </form>
          {j.kind === "review" && !j.own && (
            <label>
              <input
                type="checkbox"
                checked={independent}
                onChange={() => setIndependent(!independent)}
              />
              Я не являюсь автором проверяемого заключения
            </label>
          )}
          {t.price !== null && (
            <p>
              {approved
                ? "Вы подтвердили условия. Ожидаем решения второй стороны."
                : t.author_ok || t.expert_ok
                  ? "Вторая сторона подтвердила условия. После вашего согласия откроются контакты."
                  : "Для начала работы обеим сторонам нужно подтвердить условия."}
            </p>
          )}
          {t.price !== null && !approved && (
            <button
              className="primary"
              disabled={!j.own && j.kind === "review" && !independent}
              onClick={() => post("confirm")}
            >
              Подтвердить сотрудничество
            </button>
          )}{" "}
          <button onClick={() => reason("decline")}>Отказаться</button>
        </>
      )}
      {t.state === "active" && !j.own && (
        <button className="primary" onClick={() => post("deliver")}>
          Передать на приёмку
        </button>
      )}
      {t.state === "delivered" && j.own && (
        <>
          <button className="primary" onClick={() => post("finish")}>
            Принять работу
          </button>{" "}
          <button onClick={() => reason("revise")}>На доработку</button>
        </>
      )}
      {["active", "delivered"].includes(t.state) && (
        <>
          {" "}
          <button onClick={() => reason("cancel")}>Отменить работу</button>
        </>
      )}
      {t.state === "done" && !t.rated && (
        <>
          <h3>Оцените работу с участником</h3>
          {[1, 2, 3, 4, 5].map((i) => (
            <button
              key={i}
              aria-label={"Оценка " + i}
              onClick={() => setScore(i)}
              style={{
                color: i <= score ? "#ae6500" : "#697584",
                fontSize: 20,
              }}
            >
              ★
            </button>
          ))}
          <label>
            Отзыв без личных данных
            <input
              maxLength={350}
              value={feedback}
              onChange={(e) => setFeedback(e.target.value)}
            />
          </label>
          <button
            onClick={() => post("rate", { score, text: feedback })}
            disabled={!score}
          >
            Сохранить оценку
          </button>
        </>
      )}
      {t.rated && <p>Ваша оценка сохранена</p>}
      <button
        className="pc-subtle"
        onClick={() => {
          update();
          setSeq((n) => n + 1);
        }}
      >
        <RefreshCw size={14} /> Обновить
      </button>
    </section>
  );
}
function Coordination({ d, j, send }: { d: Data; j: Job; send: Send }) {
  const [ids, setIds] = useState(j.coordination?.candidates ?? []);
  const [saved, setSaved] = useState(false);
  const opts = d.cards
    .filter(
      (c) =>
        c.formats.includes("chamber") &&
        c.accepts_requests &&
        (!j.directions.length ||
          c.directions?.some((x) => j.directions.includes(x))),
    )
    .map((c) => ({
      id: c.number,
      name: "№ " + c.number + " · " + c.internal_name,
    }));
  return (
    <details>
      <summary>
        Подбор ПСЭ {j.coordination ? " · " + j.coordination.owner : ""}
      </summary>
      <form
        onChange={() => setSaved(false)}
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          void send(
            {
              action: "coordinate",
              job: j.id,
              candidates: ids,
              note: f.get("note"),
              stage: f.get("stage"),
            },
            () => setSaved(true),
          );
        }}
      >
        <p>
          Этот список и заметка видны только сотрудникам ПСЭ. Сохранение не
          отправляет приглашения. Ответственным станет текущий координатор.
        </p>
        <Checks list={opts} ids={ids} set={setIds} />
        <label>
          Этап
          <select
            name="stage"
            defaultValue={j.coordination?.stage || "selection"}
          >
            <option value="selection">Подбор</option>
            <option value="approval">Согласование</option>
            <option value="answered">Ответ подготовлен</option>
            <option value="closed">Закрыто</option>
          </select>
        </label>
        <label>
          Служебная заметка
          <input
            maxLength={600}
            name="note"
            defaultValue={j.coordination?.note || ""}
          />
        </label>
        <button>Сохранить подбор</button> {saved && <b>Сохранено</b>}
      </form>
    </details>
  );
}
function JobCard({
  selected,
  j,
  d,
  send,
  newPart,
  update,
}: {
  selected?: Notice;
  j: Job;
  d: Data;
  send: Send;
  newPart: (s: string) => void;
  update: () => void;
}) {
  const ts = d.threads
    .filter((t) => t.job_id === j.id)
    .sort(
      (a, b) =>
        Number(b.id === selected?.thread) - Number(a.id === selected?.thread),
    );
  const [show, setShow] = useState(!!selected?.thread),
    [ids, setIds] = useState<string[]>([]);
  const admin = d.role === "admin";
  const onMarket = d.market.some((m) => m.id === j.id);
  const publicable =
    !j.result &&
    !["court", "corporate"].includes(j.kind) &&
    ((j.scope === "closed" &&
      (j.own || (admin && !j.directions.length && j.allow_market))) ||
      (j.scope === "direct" &&
        j.own &&
        ts.every((t) => t.state === "declined")));
  return (
    <div>
      <section className="pse-job">
        <div className="pc-row">
          <span className="pc-meta">
            {sources[j.source]} · № {short(j.id)}
          </span>
          <b>
            {j.result
              ? states[j.result]
              : j.scope === "closed"
                ? "У координатора"
                : j.scope === "direct"
                  ? "Личное предложение"
                  : "На бирже заказов"}
          </b>
        </div>
        <h2><i className={"pse-icon ico-"+(j.kind==="review"?"review":j.kind==="joint"?"team":j.kind==="corporate"?"building":"case")} />{kinds[j.kind]}</h2>
        <p>{j.summary}</p>
        {admin && !j.result && j.scope === "market" && (
          <span className="pc-tag">{j.reply_count == null ? "Нет данных об откликах" :
            j.reply_count ? "Откликов · " + j.reply_count : "Пока без откликов"}</span>
        )}
        {j.scope === "closed" && !j.result && !["court","corporate"].includes(j.kind) && (
          <p>{!j.directions.length && j.allow_market
            ? "Автор разрешил публикацию на бирже после уточнения вида экспертизы."
            : "Публикацию на бирже может запустить только автор заявки."}</p>
        )}
        <p>
          {[names(d.directions, j.directions), j.other_direction]
            .filter(Boolean)
            .join(" · ") || "Нужна помощь с выбором направления"}
        </p>
        <p>
          {j.region_id
            ? "Выезд · " + names(d.regions, [j.region_id])
            : "Дистанционно"}{" "}
          · {cash(j.budget)} {j.due ? " · до " + fmt(j.due) : ""}
        </p>
        {j.own && j.scope === "direct" && (
          <p>Личное приглашение эксперту № {j.target_no}</p>
        )}
        {j.parent_id && <p>Исходная работа № {short(j.parent_id)}</p>}
        {onMarket && (
          <button
            className="primary"
            onClick={() => {
              const independent =
                j.kind !== "review" ||
                confirm("Подтверждаете, что не являетесь автором заключения?");
              if (independent)
                void send({ action: "reply", job: j.id, independent });
            }}
          >
            Откликнуться
          </button>
        )}
        {ts.length > 0 && (
          <button
            className="primary"
            onClick={() => {
              setShow(!show);
              if (!show)
                void call({ action: "openJob", job: j.id })
                  .then(notify)
                  .catch(() => {});
            }}
          >
            <MessagesSquare size={16} />
            {show ? "Скрыть диалоги" : "Диалоги (" + ts.length + ")"}
          </button>
        )}
        {d.can && ts.some((t) => t.opened_at) && (
          <>
            {" "}
            <button onClick={() => newPart("joint")}>
              Найти соисполнителя
            </button>{" "}
            <button onClick={() => newPart("review")}>Заказать рецензию</button>
          </>
        )}
        {admin && j.scope === "closed" && (
          <Coordination j={j} d={d} send={send} />
        )}
        {publicable && (
          <>
            {!j.directions.length && (
              <Directions list={d.directions} ids={ids} set={setIds} />
            )}{" "}
            <button
              disabled={!j.directions.length && !ids.length}
              onClick={() => {
                if (
                  confirm(
                    "Опубликовать заявку на бирже заказов для экспертов подходящего профиля?",
                  )
                )
                  void send({ action: "publish", job: j.id, directions: ids });
              }}
            >
              Опубликовать на бирже заказов
            </button>
          </>
        )}
      </section>
      {show &&
        ts.map((t) => (
          <Conversation
            key={t.id}
            t={t}
            j={j}
            send={send}
            today={d.period.today}
            update={update}
          />
        ))}
    </div>
  );
}
export default function Pilot() {
  const { state } = useAuth();
  if (state.kind === "loading") return <p className="p-8">Проверяем вход…</p>;
  if (state.kind !== "authenticated") {
    const customer = location.pathname === "/customer/new-request";
    const kind = new URLSearchParams(location.search).get("kind") || "exam";
    const remember = () => {
      const alert = new URLSearchParams(location.search).get("alert");
      if (alert) sessionStorage.setItem("pse-alert", alert);
      if (customer) sessionStorage.setItem("palata-pilot-intent", kind);
      else sessionStorage.removeItem("palata-pilot-intent");
    };
    return (
      <div className="pilot pse-gate">
        <section>
          <i className="pse-icon ico-doc" aria-hidden="true"/>
          <h1>{customer ? kinds[kind] || "Обращение" : "Заказы и коллеги"}</h1>
          <p>
            {customer
              ? "Войдите или зарегистрируйтесь, чтобы описать задачу, получить отклики экспертов и согласовать условия."
              : "Войдите как эксперт для работы с заказами и доступа к каталогу коллег."}
          </p>
          <a onClick={remember} href="/login">
            Войти
          </a>{" "}
          <a onClick={remember} href={customer ? "/register?role=customer" : "/register?role=expert"}>
            Зарегистрироваться
          </a>
        </section>
      </div>
    );
  }
  return <Workspace key={state.user.id} owner={state.user.id} />;
}
type ReportRow = Pick<
  Job,
  "id" | "kind" | "source" | "scope" | "directions"
> & {
  created_at: string;
  discussions: number;
  first_reply: string | null;
  opened_at: string | null;
  price: number | null;
  state: string;
};
async function downloadReport(d: Data) {
  const rows = await request<ReportRow[]>("/report");
  const lines = [
    [
      "Обращение",
      "Создано (UTC)",
      "Источник",
      "Вид",
      "Размещение",
      "Направления",
      "Диалоги",
      "Первый ответ (UTC)",
      "Согласовано (UTC)",
      "Стоимость, ₽",
      "Статус",
    ],
  ];
  for (const r of rows) {
    lines.push([
      short(r.id),
      r.created_at,
      sources[r.source],
      kinds[r.kind],
      r.scope === "closed"
        ? "Закрытое"
        : r.scope === "direct"
          ? "Адресное"
          : "Биржа заказов",
      names(d.directions, r.directions),
      String(r.discussions),
      r.first_reply || "",
      r.opened_at || "",
      String(r.price ?? ""),
      states[r.state] || "Ожидание",
    ]);
  }
  const csv = lines
    .map((line) =>
      line
        .map(
          (cell) =>
            '"' +
            cell.replace(/^[=+@-]/, "'" + "$&").replaceAll('"', '""') +
            '"',
        )
        .join(";"),
    )
    .join("\r\n");
  const url = URL.createObjectURL(
    new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = "Обращения-пилота-" + d.period.today + ".csv";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
type ExchangeView = "open" | "queue" | "answered" | "waiting";

function exchangeSummary(jobs: Job[]) {
  const open = jobs.filter(j => j.scope === "market" && !j.result);
  const queue = jobs.filter(j => !j.result && j.scope === "closed" &&
    !["court", "corporate"].includes(j.kind) && !j.directions.length && j.allow_market);
  const answered = open.filter(j => (j.reply_count ?? 0) > 0);
  const waiting = open.filter(j => j.reply_count === 0);
  const replies = open.some(j => j.reply_count == null) ? null :
    answered.reduce((sum, j) => sum + (j.reply_count ?? 0), 0);
  return { open, queue, answered, waiting, replies };
}

function Workspace({ owner }: { owner: string }) {
  const [view, setView] = useState<ExchangeView>("open");
  const [published, setPublished] = useState("");
  const [selected, focus] = useState<Notice>();
  const [d, setData] = useState<Data>(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [tab, setTab] = useState(""),
    [kind, setKind] = useState("exam"),
    [target, setTarget] = useState<Card>(),
    [parent, setParent] = useState<string>();
  const [filter, setFilter] = useState(""),
    [q, setQ] = useState("");
  const generation = useRef(0),
    sending = useRef(false);
  async function reload() {
    const id = ++generation.current;
    try {
      const data = await request<Data>();
      if (generation.current === id) setData(data);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  useEffect(() => {
    void reload();
    const timer = setInterval(() => {
      if (!document.hidden) void reload();
    }, 25000);
    return () => {
      clearInterval(timer);
      generation.current++;
    };
  }, []);
  const go = (next: string) => {
    if (document.querySelector('.ep-form[data-dirty="true"]')) {
      if (next === "profile") return;
      if (!confirm("Изменения в анкете не сохранены. Перейти в другой раздел и потерять изменения?")) return;
    }
    setView("open");
    setPublished("");
    focus(undefined);
    if (location.pathname === "/pilot" || (location.pathname === "/customer/new-request" && next!=="new")) {
      const tabPath = ["messages", "settings", "profile", "catalog", "exchange", "market"].includes(next)
        ? "?tab=" + next
        : "";
      history.replaceState(null, "", "/pilot" + tabPath);
    }
    setTab(next);
    setFilter("");
    setQ("");
    setError("");
    if (next === "settings") {
      requestAnimationFrame(() =>
        document.querySelector(".ps-form")?.scrollIntoView({ block: "start" }),
      );
    } else window.scrollTo(0, 0);
  };
  const send: Send = async (payload, after) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await request<{ id?: string }>("", payload);
      if (payload.action === "account") {setTab("profile"); if (!d?.profile) window.scrollTo(0,0);}
      if (payload.action === "completeNotifications") go(d?.cert ? "market" : "profile");
      if (payload.action === "create") go("own");
      if (payload.action === "reply") go("work");
      if (payload.action === "publish" && d?.role === "admin") {
        go("exchange");
        setPublished(short(String(payload.job)));
      }
      after?.(result);
    } catch (e) {
      setError((e as Error).message);
      if (payload.action === "account") window.scrollTo(0, 0);
    } finally {
      await reload();
      setBusy(false);
      sending.current = false;
    }
  };
  if (!d)
    return (
      <div className="pilot pse-gate">
        <section>
          <i className="pse-icon ico-doc" aria-hidden="true"/>
          {error || "Загружаем обращения…"}{" "}
          {error && <button onClick={reload}>Повторить</button>}
        </section>
      </div>
    );
  const admin = d.role === "admin",
    expert = d.role === "expert";
  const intent =
    location.pathname === "/customer/new-request"
      ? new URLSearchParams(location.search).get("kind") || "exam"
      : "";
  const setup=expert && d.profile?.participation?.notificationsPending===true;
  const current = setup ? "notifications" : expert && !d.profile ? "profile" :
    tab ||
    (admin && new URLSearchParams(location.search).get("tab") === "exchange" ? "exchange" : "") ||
    (admin && new URLSearchParams(location.search).get("tab")==="catalog" ? "catalog" : "") ||
    (new URLSearchParams(location.search).get("tab") === "messages"
      ? "messages"
      : "") ||
    (!expert && d.mayCreate && intent
      ? "new"
      : expert &&
          (!d.profile ||
            new URLSearchParams(location.search).get("tab") === "profile")
        ? "profile"
        : expert &&
            new URLSearchParams(location.search).get("tab") === "settings"
          ? "profile"
          : expert && d.can
            ? "market"
            : admin
              ? "all"
              : expert
                ? "work"
                : "own");
  const create = (k: string, c?: Card, p?: string) => {
    setTarget(c);
    setParent(p);
    setKind(k);
    go("new");
  };
  const exchange = admin && current === "exchange" ? exchangeSummary(d.jobs) : null;
  const list = (
    exchange ? exchange[view] : current === "market"
      ? d.market
      : d.jobs.filter(
          (j) => current === "all" || (current === "own" ? j.own : !j.own),
        )
  ).filter(
    (j) =>
      (!selected || j.id === selected.job) &&
      (!filter || j.kind === filter) &&
      [
        j.summary,
        j.other_direction,
        short(j.id),
        names(d.directions, j.directions),
        names(d.regions, [j.region_id || ""]),
      ]
        .join(" ")
        .toLowerCase()
        .includes(q.toLowerCase().trim()),
  );
  const tabs: [string, string, typeof Users][] = [
    ...(expert && d.can
      ? [["market", "Биржа заказов", ClipboardList] as [string, string, typeof Users]]
      : []),
    ["own", "Мои обращения", ClipboardList],
  ];
  if (expert) tabs.push(["work", "Мои заказы", MessagesSquare]);
  if (admin) tabs.unshift(["all", "Все обращения", ClipboardList], ["exchange", "Управление биржей", ClipboardList]);
  if (d.can || admin)
    tabs.push(["catalog", admin ? "База экспертов" : "Каталог коллег", Users]);
  if (expert) tabs.unshift(["profile", "Мой профиль", UserRound]);

  tabs.push([
    "messages",
    admin
      ? "Сообщения и мероприятия"
      : expert
        ? "Сообщения ПСЭ"
        : "Уведомления",
    MessagesSquare,
  ]);
  const openOrder = (a: Notice) => {
    const mine = d.jobs.find((j) => j.id === a.job);
    const market = d.market.some((j) => j.id === a.job);
    if (!mine && !market) {
      setError("Предложение закрыто или больше вам недоступно.");
      void call({ action: "read", alert: a.id })
        .then(notify)
        .catch(() => {});
      return;
    }
    go(mine ? (mine.own ? "own" : "work") : "market");
    focus(a);
    void call({ action: "openJob", job: a.job })
      .then(notify)
      .catch((e) => setError(e.message));
  };
  return (
    <main className="pilot" data-role={d.role} data-view={current}>
      <div className="pc-row pse-dash-title">
        <div><span className="pse-mode">Площадка работает в тестовом режиме</span>
        <h1>
          {admin
            ? "Рабочее место ПСЭ"
            : expert
              ? "Кабинет эксперта"
              : "Кабинет заказчика"}
        </h1></div>
        <button onClick={reload} aria-label="Обновить список">
          <RefreshCw size={16} />
          Обновить
        </button>
      </div>

      {expert && !setup && !d.can && current !== "profile" && (
        <p>
          {!d.cert
            ? "Для доступа к новым задачам нужен действующий сертификат ПСЭ с подтверждённым направлением."
            : !d.profile
              ? "Сохраните профиль, чтобы начать получать предложения."
              : d.period.phase === "members"
                ? "Для новых заказов нужен подтверждённый статус участника СРО «ЦСЭ»."
                : ""}
        </p>
      )}
      {expert && !d.cert && (setup || current==="profile") && <p>Анкету можно сохранить без сертификата. Чтобы получать заказы, подтвердите действующий сертификат и направление через Палату. <a style={{textDecoration:"underline"}} href="mailto:info@platformaekspertov.ru?subject=Подтверждение%20сертификата">Написать в Палату</a></p>}
      {expert && d.cert && d.profile && !d.profile.accepts_requests && (
        <p>Приём заказов приостановлен. Его можно включить в профиле.</p>
      )}
      {d.mayCreate &&
        !setup && (!expert || !!d.profile) && !exchange &&
        current !== "messages" &&
        current !== "new" &&
        current !== "profile" && (
          <div className="pc-actions">
            {d.customerDraft && <button className="primary" onClick={()=>create(d.customerDraft!.data.kind)}>Продолжить заявку</button>}
            {expert ? (
              <>
                {d.can && current !== "market" && <button className="primary" onClick={() => go("market")}>
                  <i className="pse-icon ico-case"/>Открыть биржу заказов
                </button>}
                <button onClick={() => create("transfer")}>
                  <i className="pse-icon ico-send"/>Передать заказ
                </button>
                <button onClick={() => create("joint")}>
                  <i className="pse-icon ico-team"/>Найти соисполнителя
                </button>
              </>
            ) : (
              <button className="primary" onClick={() => create("exam")}>
                <i className="pse-icon ico-doc"/>
                {admin ? "Завести обращение" : "Заказать экспертизу"}
              </button>
            )}
            <button onClick={() => create("review")}><i className="pse-icon ico-review"/>Заказать рецензию</button>
            {!expert && (
              <button onClick={() => create("corporate")}>
                <i className="pse-icon ico-building"/>Корпоративный проект
              </button>
            )}
          </div>
        )}
      {admin && !exchange && current !== "messages" && current !== "catalog" && (
        <button
          onClick={() => downloadReport(d).catch((e) => setError(e.message))}
        >
          Выгрузить обращения без ФИО (CSV)
        </button>
      )}
      <div className="pc-tabs">
        {tabs.filter(([id])=>!setup && (!expert||!!d.profile||id==="profile")).map(([id, title, Icon]) => (
          <button key={id} aria-pressed={current === id} onClick={() => go(id)}>
            <Icon size={16} />
            {title}
          </button>
        ))}
        {!admin && !expert && <>
          <a href="/customer?tab=profile"><UserRound size={16}/> Мой профиль</a>
          <a href="/customer?tab=requests"><ClipboardList size={16}/> Архив заказов</a>
        </>}
      </div>
      {error && (
        <div role="alert" className="pc-alert">
          {error} <button onClick={() => setError("")}>Закрыть</button>
        </div>
      )}
      <fieldset disabled={busy}>
        {expert && ["own", "market", "work"].includes(current) && !selected && (
          <Upcoming />
        )}
        {selected && (
          <div className="pc-row">
            <b>Заказ из уведомления</b>
            <button onClick={() => go(current)}>Показать все заказы</button>
          </div>
        )}
        {setup ? (<>
          <h2 role="status">Ваш профиль успешно создан</h2>
          <p>Выберите, о чём получать письма, и сохраните настройки, чтобы завершить регистрацию.</p>
          <Notifications canOpen={!!d.cert} owner={owner} role={d.role} finishing={busy} email={d.account?.email} finish={emailTopics=>void send({action:"completeNotifications",emailTopics})}/>
        </>) : current === "profile" && d.account ? (
          <ExpertProfile
            account={d.account}
            profile={d.profile}
            directions={d.directions}
            regions={d.regions}
            go={go}
            saveDraft={(data,revision)=>request<{revision:string}>("",{action:"draft",data,revision})}
            save={async(values,ok)=>{await send(values, result=>ok((result as {revision?:string}).revision));}}
          />
        ) : current === "messages" ? (
          <Messages d={d} owner={owner} order={openOrder} />
        ) : current === "new" && d.mayCreate ? (
          <>
            <button
              className="pc-subtle"
              onClick={() => go(target ? "catalog" : "own")}
            >
              <ChevronLeft size={16} />
              Назад
            </button>
            <Composer
              onDraft={value=>setData(prev=>prev?{...prev,customerDraft:value}:prev)}
              d={d}
              send={send}
              initial={
                tab
                  ? kind
                  : ["exam", "review", "corporate"].includes(intent)
                    ? intent
                    : "exam"
              }
              target={target}
              parent={parent}
            />
          </>
        ) : current === "catalog" ? (
          <Catalog
            d={d}
            send={send}
            choose={(c) =>
              create(
                c.formats.includes("exam")
                  ? "transfer"
                  : c.formats.includes("joint") || c.formats.includes("complex")
                    ? "joint"
                    : "review",
                c,
              )
            }
          />
        ) : (
          <>
            {exchange && <section className="pc-exchange">
              <h2>Управление биржей</h2>
              {published && <p role="status">Заявка № {published} опубликована на бирже заказов.</p>}
              <div className="pc-metrics" role="group" aria-label="Отбор заявок биржи">
                {([
                  ["open", "На бирже", exchange.open.length],
                  ["queue", "Ждут публикации", exchange.queue.length],
                  ["answered", "Всего откликов", exchange.replies ?? "—"],
                  ["waiting", "Без откликов", exchange.replies == null ? "—" : exchange.waiting.length],
                ] as const).map(([key, label, count]) =>
                  <button key={key} aria-pressed={view === key} onClick={() => {
                    setView(key); setFilter(""); setQ(""); setPublished("");
                  }}><strong>{count}</strong>{label}</button>)}
              </div>
              <p>{view === "queue"
                ? "Автор разрешил публикацию. Уточните вид экспертизы, выберите направление и опубликуйте заявку. Остальные обращения доступны в разделе «Все обращения»."
                : view === "answered" ? "Заявки с откликами. Счётчик учитывает каждый отклик на открытые заказы."
                : view === "waiting" ? "На эти открытые заявки пока никто не откликнулся."
                : "Открытые заявки без назначенного исполнителя. Их видят эксперты подходящего профиля в личном кабинете."}</p>
              <b aria-live="polite">Найдено заявок · {list.length}</b>
            </section>}
            {current === "market" && <>
              <h2>Биржа заказов</h2>
              <p>Здесь собраны заявки по вашему профилю. После отклика заявка перейдёт в «Мои заказы».</p>
            </>}
            <div className="pc-row pc-filter">
              <Search size={18} />
              <input
                className="pc-grow"
                aria-label="Поиск"
                placeholder="Направление, регион или номер"
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
              <select
                aria-label="Вид задачи"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              >
                <option value="">Все виды задач</option>
                {Object.entries(kinds).map(([id, k]) => (
                  <option value={id} key={id}>
                    {k}
                  </option>
                ))}
              </select>
            </div>
            {list.length ? (
              list.map((j) => (
                <JobCard
                  key={j.id}
                  selected={selected}
                  d={d}
                  j={j}
                  send={send}
                  update={reload}
                  newPart={(k) => create(k, undefined, j.id)}
                />
              ))
            ) : (
              <section>
                <h2>
                  {q || filter
                    ? "Совпадений нет"
                    : exchange ? "В этой группе пока нет заявок"
                    : current === "market"
                      ? "Подходящих заказов пока нет"
                      : "Здесь пока нет обращений"}
                </h2>
                <p>
                  {exchange ? "Выберите другую группу заявок или измените условия поиска."
                    : current === "market"
                    ? "Проверьте направления, регион и настройки участия. Здесь появятся подходящие предложения."
                    : current === "work"
                      ? "Здесь появятся приглашения и ваши отклики."
                      : "Создайте обращение, чтобы обсудить его с исполнителем."}
                </p>
              </section>
            )}
          </>
        )}
      </fieldset>
    </main>
  );
}
