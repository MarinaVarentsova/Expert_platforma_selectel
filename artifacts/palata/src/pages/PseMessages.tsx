import { useEffect, useState } from "react";
import {
  Bell,
  CalendarDays,
  ChevronRight,
  Mail,
  MessageCircle,
} from "lucide-react";
import {
  call,
  notify,
  noticeUrl,
  type Feed,
  type Notice,
} from "@/components/PseBell";
import {
  Compose,
  labels,
  stamp,
  local,
  utc,
  type Directory,
  type Draft,
} from "./PseCompose";
import { Notifications } from "./PilotNotifications";
import "./PseMessages.css";
type Post = Draft & {
  published?: string;
  has_dialog?: boolean;
  expires?: string;
  opened?: string;
  hidden?: string;
  closed: boolean;
  starts?: string;
  cancelled: boolean;
  ended: boolean;
  attending?: boolean;
  join?: string;
  kind?: string;
  title?: string;
  total: number;
  reads: number;
  going: number;
  declined: number;
  dialogs: number;
};
type Detail = {
  post: Post;
  people?: {
    name: string;
    number: string;
    owner?: string;
    closed: boolean;
    latest?: string;
    attending?: boolean;
    opened?: string;
  }[];
  history: {
    action: string;
    actor: string;
    number: string;
    created: string;
    body: string;
    incoming: boolean;
  }[];
};
type Box = Feed & { posts: Post[] };
const params = () => new URLSearchParams(location.search);
const kindOf = (p: Post) => p.kind || p.content.kind;
const titleOf = (p: Post) => p.title || p.content?.title || "Без заголовка";
const status = (p: Post) =>
  !p.published
    ? "Черновик"
    : p.cancelled
      ? "Отменено"
      : p.ended
        ? "Завершено"
        : p.attending
          ? "Вы записаны"
          : p.attending === false
            ? "Вы отказались"
            : labels[kindOf(p)];
export function composeFor(numbers: string[]) {
  sessionStorage.setItem("pse-audience", JSON.stringify(numbers));
  location.assign("/pilot?tab=messages&compose=1");
}
function calendar(p: Post) {
  const date = (ms: number) =>
    new Date(ms).toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";
  const start = Date.parse(p.starts!);
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//PSE//Community//RU",
    "BEGIN:VEVENT",
    "UID:" + p.id + "@platformaekspertov.ru",
    "SEQUENCE:" + p.revision,
    "DTSTAMP:" + date(Date.now()),
    "DTSTART:" + date(start),
    "DTEND:" + date(start + 60000 * (p.content.duration || 60)),
    "SUMMARY:" +
      p.content.title.replace(/[\\,;]/g, "\\$&").replace(/[\r\n]+/g, " "),
    "URL:" + p.join,
    "BEGIN:VALARM",
    "ACTION:DISPLAY",
    "DESCRIPTION:ПСЭ",
    "TRIGGER:-PT1H",
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ];
  const url = URL.createObjectURL(
    new Blob([lines.join("\r\n")], { type: "text/calendar;charset=utf-8" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = "PSE-" + p.id + ".ics";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
function useBox() {
  const [data, set] = useState<Box>(),
    [error, say] = useState("");
  useEffect(() => {
    let active = true,
      seq = 0;
    const refresh = async () => {
      const id = ++seq;
      try {
        const r = await call<Box>();
        if (active && id === seq) {
          set(r);
          say("");
        }
      } catch (e) {
        if (active) say((e as Error).message);
      }
    };
    void refresh();
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 20000);
    window.addEventListener("pse-update", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("pse-update", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, []);
  return { data, error };
}
export function Upcoming() {
  const { data } = useBox();
  const p = data?.posts
    .filter(
      (x) =>
        x.starts &&
        Date.parse(x.starts) > Date.now() &&
        !x.cancelled &&
        !x.hidden &&
        x.attending !== false,
    )
    .sort((a, b) => Date.parse(a.starts!) - Date.parse(b.starts!))[0];
  if (!p) return null;
  return (
    <div className="pse-next">
      <CalendarDays size={23} />
      <div>
        <b>
          {p.attending ? "Вы записаны" : "Приглашение ПСЭ"} · {stamp(p.starts)}
        </b>
        <br />
        {titleOf(p)}
      </div>
      <a href={"/pilot?tab=messages&post=" + p.id}>
        {p.attending ? "К мероприятию" : "Подробнее"}
      </a>
      <button
        className="pc-subtle"
        onClick={() => call({ action: "hide", id: p.id }).then(notify)}
      >
        Свернуть
      </button>
    </div>
  );
}
export function Messages({
  d,
  owner,
  order,
}: {
  d: Directory & { role: string; account?: {email:string} };
  owner: string;
  order: (a: Notice) => void;
}) {
  const admin = d.role === "admin",
    expert = d.role === "expert";
  const [to, setTo] = useState<string[] | undefined>(() =>
    admin && params().has("compose")
      ? JSON.parse(sessionStorage.getItem("pse-audience") || "[]")
      : undefined,
  );
  const [view, go] = useState(
      to ? "compose" : params().get("settings") ? "settings" : "all",
    ),
    [focus, select] = useState(""),
    [peer, pick] = useState(""),
    [detail, fill] = useState<Detail>(),
    [message, say] = useState(""),
    [error, warn] = useState(""),
    [body, write] = useState(""),
    [busy, wait] = useState(false);
  const { data, error: loadError } = useBox();
  const [start, time] = useState(""),
    [join, url] = useState("");
  const post = detail?.post,
    person = detail?.people?.find((p) => p.number === peer);
  const adminTabs = {
    all: "Все",
    dialogs: "Ответы",
    events: "Мероприятия",
    news: "Объявления",
    personal: "Личные",
    drafts: "Черновики",
    orders: "Заказы",
  };
  const userTabs = expert
    ? {
        all: "Все",
        orders: "Заказы",
        events: "Мероприятия",
        mine: "Мои мероприятия",
        news: "Объявления",
        personal: "Личные",
      }
    : { all: "Все", orders: "Заказы" };
  function reset(next: string) {
    select("");
    setTo(undefined);
    sessionStorage.removeItem("pse-audience");
    fill(undefined);
    pick("");
    warn("");
    say("");
    write("");
    go(next);
    if (params().get("tab") === "messages")
      history.replaceState(null, "", "/pilot?tab=messages");
  }
  useEffect(() => {
    let active = true;
    async function init() {
      const id = params().get("alert"),
        post = params().get("post");
      if (id) {
        const a = await call<Notice>(
          undefined,
          "/alert/" + encodeURIComponent(id),
        );
        if (!active) return;
        if (a.job) {
          order(a);
          return;
        }
        await call({ action: "read", alert: id });
        if (!active) return;
        notify();
        if (a.post) {
          select(a.post);
          pick(a.peer || "");
        } else say("Проверка уведомлений открыта.");
      } else if (post && /^[a-f0-9-]{36}$/i.test(post)) select(post);
    }
    init().catch((e) => {
      if (active) warn(e.message);
    });
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    if (!focus) return;
    let active = true;
    const read = async (initial = false) => {
      try {
        const v = await call<Detail>(undefined, "/" + focus);
        if (!active) return;
        fill(v);
        if (initial) {
          time(local(v.post.starts));
          url(v.post.content.join || "");
          if (!admin || peer) {
            await call({ action: "open", id: focus, number: peer });
            notify();
          }
        }
      } catch (e) {
        if (active) warn((e as Error).message);
      }
    };
    void read(true);
    const tick = setInterval(() => {
      if (!document.hidden) void read();
    }, 12000);
    return () => {
      active = false;
      clearInterval(tick);
    };
  }, [focus, peer]);
  async function act(action: string, extra: Record<string, unknown> = {}) {
    if (
      (action === "cancel" || action === "close") &&
      !confirm(
        action === "cancel"
          ? "Отменить мероприятие и уведомить записавшихся?"
          : "Закрыть этот диалог?",
      )
    )
      return;
    wait(true);
    warn("");
    say("");
    try {
      await call({
        action,
        id: focus,
        number: peer,
        revision: post?.revision,
        ...extra,
      });
      if (action === "reply") write("");
      if (focus) fill(await call<Detail>(undefined, "/" + focus));
      if (action === "change")
        say("Обновлено. Записавшимся отправлено уведомление.");
      notify();
    } catch (e) {
      warn((e as Error).message);
    } finally {
      wait(false);
    }
  }
  const list = data?.posts.filter((p) =>
    view === "drafts"
      ? !p.published
      : p.published &&
        (view === "all" ||
          view === kindOf(p) ||
          (view === "personal" && p.has_dialog) ||
          (view === "mine" && p.attending) ||
          (view === "dialogs" && p.dialogs)),
  );
  const alerts = data?.alerts.filter((a) =>
    view === "orders"
      ? !!a.job
      : view === "dialogs"
        ? !!a.peer
        : (view === "all" &&
            (!a.post || a.peer || (a.response && !a.opened))) ||
          (view === "personal" &&
            a.topic === "personal" &&
            !a.opened &&
            !list?.some((p) => p.id === a.post)),
  );
  const composing = admin && (view === "compose" || (post && !post.published));
  const opened = post && post.published;
  const conversation = detail?.history.filter(
    (h) => h.action === "reply" && (!admin || h.number === peer),
  );
  return (
    <div className="pse-messages">
      <div className="pc-row">
        <h2>
          {admin
            ? "Сообщения и мероприятия"
            : expert
              ? "Сообщения ПСЭ"
              : "Уведомления"}
        </h2>
        <div className="pc-row">
          {admin && view !== "compose" && (
            <button className="primary" onClick={() => reset("compose")}>
              Создать сообщение
            </button>
          )}
            {d.role==="expert" && <button onClick={() => reset("settings")}>
            <Bell size={16} />
            Настроить уведомления
          </button>}
        </div>
      </div>
      {focus || view === "settings" || composing ? (
        <button
          className="pc-subtle"
          onClick={() =>
            reset(["compose", "settings"].includes(view) ? "all" : view)
          }
        >
          ← К списку
        </button>
      ) : (
        <div className="pc-tabs">
          {Object.entries(admin ? adminTabs : userTabs).map(([id, name]) => (
            <button
              aria-pressed={view === id}
              key={id}
              onClick={() => reset(id)}
            >
              {name}
            </button>
          ))}
        </div>
      )}
      {message && (
        <div role="status" className="pc-note">
          {message}
        </div>
      )}
      {(error || loadError) && (
        <div className="pc-alert" role="alert">
          {error || loadError}
        </div>
      )}
      {composing ? (
        <Compose
          key={post?.id || "new"}
          d={d}
          draft={post}
          to={to}
          done={(s) => {
            reset("all");
            say(s);
            notify();
          }}
        />
      ) : view === "settings" ? (
        <Notifications owner={owner} role={d.role} email={d.account?.email} />
      ) : opened && detail ? (
        <fieldset disabled={busy}>
          <section>
            <div className="pc-meta">{status(post)} · ПСЭ</div>
            <h2>{post.content.title}</h2>
            <p className="pse-text">{post.content.body}</p>
            {!post.ended && post.content.url && (
              <a href={post.content.url} target="_blank" rel="noreferrer">
                {post.content.label}
              </a>
            )}
            {post.expires && <p>Актуально до {stamp(post.expires)}</p>}
            {post.starts && (
              <>
                <b>
                  {stamp(post.starts)} · {post.content.duration} мин
                </b>
                <p>
                  Ведущий — {post.content.speaker}
                  {post.content.capacity
                    ? " · Мест — " + post.content.capacity
                    : ""}
                </p>
                {post.cancelled ? (
                  <b>Мероприятие отменено</b>
                ) : admin ? (
                  <details>
                    <summary>
                      Изменить время или ссылку, отменить мероприятие
                    </summary>
                    <label>
                      Начало по Москве
                      <input
                        type="datetime-local"
                        value={start}
                        onChange={(e) => time(e.target.value)}
                      />
                    </label>
                    <label>
                      Ссылка подключения
                      <input
                        value={join}
                        onChange={(e) => url(e.target.value)}
                      />
                    </label>
                    <div className="pc-row">
                      <button
                        onClick={() =>
                          act("change", { starts: utc(start), join })
                        }
                      >
                        Сохранить и уведомить записавшихся
                      </button>
                      <button onClick={() => act("cancel")}>
                        Отменить мероприятие
                      </button>
                    </div>
                  </details>
                ) : (
                  <div className="pc-actions">
                    {post.attending && post.join && (
                      <>
                        <a href={post.join} target="_blank" rel="noreferrer">
                          Подключиться
                        </a>
                        <button onClick={() => calendar(post)}>
                          Добавить в календарь
                        </button>
                      </>
                    )}
                    {Date.parse(post.starts) > Date.now() && (
                      <>
                        {!post.attending && (
                          <button
                            className="primary"
                            onClick={() => act("rsvp", { attending: true })}
                          >
                            Записаться
                          </button>
                        )}
                        {post.attending !== false && (
                          <button
                            onClick={() => act("rsvp", { attending: false })}
                          >
                            {post.attending
                              ? "Отменить запись"
                              : "Не смогу участвовать"}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                )}
              </>
            )}
          </section>
          {admin && (
            <section>
              <h2>Получатели · {detail.people?.length}</h2>
              {detail.people?.map((p) => (
                <div key={p.number} className="pc-row pse-peer">
                  <span>
                    {p.name} · № {p.number}
                    <br />
                    <small>
                      {p.opened ? "Открыто" : "Не открыто"}
                      {p.attending
                        ? " · Записан"
                        : p.attending === false
                          ? " · Отказался"
                          : ""}
                      {p.owner && " · " + p.owner}
                    </small>
                  </span>
                  {post.content.replies && (
                    <button
                      className={peer === p.number ? "primary" : ""}
                      onClick={() => {
                        pick(p.number);
                        write("");
                      }}
                    >
                      {p.closed
                        ? "Закрыт"
                        : p.latest
                          ? "Есть ответ"
                          : "Личный диалог"}
                    </button>
                  )}
                </div>
              ))}
              <details>
                <summary>Служебная история</summary>
                {detail.history.map((h, i) => (
                  <p key={i}>
                    {stamp(h.created)} · {h.actor} ·{" "}
                    {
                      (
                        {
                          publish: "Публикация",
                          draft: "Черновик",
                          reply: "Ответ",
                          close: "Диалог закрыт",
                          take: "Назначен ответственный",
                          change: "Изменение мероприятия",
                          cancel: "Отмена",
                          register: "Запись",
                          withdraw: "Отказ",
                        } as Record<string, string>
                      )[h.action]
                    }{" "}
                    {h.number && "№ " + h.number}
                  </p>
                ))}
              </details>
            </section>
          )}
          {post.content.replies && (!admin || person) && (
            <section>
              <h2>
                {admin ? "Переписка · " + person?.name : "Личный диалог с ПСЭ"}
              </h2>
              {!admin && <p>Ответ видят только сотрудники ПСЭ.</p>}
              {conversation?.map((h, i) => (
                <div className="pse-reply" key={i}>
                  <small>
                    {h.incoming ? (admin ? person?.name : "Вы") : "ПСЭ"} ·{" "}
                    {stamp(h.created)}
                  </small>
                  <div className="pse-text">{h.body}</div>
                </div>
              ))}
              {person?.closed || post.closed ? (
                <p>Диалог закрыт</p>
              ) : (
                <>
                  <label>
                    Ваш ответ
                    <textarea
                      maxLength={2000}
                      value={body}
                      onChange={(e) => write(e.target.value)}
                    />
                  </label>
                  <div className="pc-actions">
                    <button
                      className="primary"
                      disabled={!body.trim()}
                      onClick={() => act("reply", { body })}
                    >
                      Отправить ответ
                    </button>
                    {admin && (
                      <>
                        <button onClick={() => act("take")}>
                          Взять в работу
                        </button>
                        <button onClick={() => act("close")}>
                          Закрыть диалог
                        </button>
                      </>
                    )}
                  </div>
                </>
              )}
            </section>
          )}
        </fieldset>
      ) : focus || !data ? (
        <p>{error || loadError ? "" : "Загружаем сообщения…"}</p>
      ) : (
        <>
          {view === "all" && !!data.unread && (
            <div className="pc-row">
              <b>Непрочитанных уведомлений — {data.unread}</b>
              <button onClick={() => act("readAll")}>
                Отметить уведомления прочитанными
              </button>
            </div>
          )}
          {!!alerts?.length && (
            <section>
              <h2>{view === "orders" ? "По заказам" : "Уведомления"}</h2>
              {alerts.map((n) => (
                <a className="pse-item" href={noticeUrl(n.id)} key={n.id}>
                  <Mail size={18} />
                  <span>
                    {!n.opened && "● "}
                    {n.title}
                    <small>{stamp(n.created)}</small>
                  </span>
                  <ChevronRight size={18} />
                </a>
              ))}
            </section>
          )}
          {!!list?.length && (
            <section>
              {list.map((p) => (
                <button
                  key={p.id}
                  className="pse-item"
                  onClick={() => select(p.id)}
                >
                  {p.starts ? (
                    <CalendarDays size={21} />
                  ) : (
                    <MessageCircle size={21} />
                  )}
                  <span>
                    <small>
                      {status(p)} · {stamp(p.starts || p.published)}
                    </small>
                    {data.alerts.some((a) => a.post === p.id && !a.opened) &&
                      "● "}
                    {titleOf(p)}
                    {admin && p.published && (
                      <small>
                        Получили {p.total} · Открыли {p.reads}
                        {p.starts &&
                          " · Записались " +
                            p.going +
                            " · Отказались " +
                            p.declined}{" "}
                        · Диалоги {p.dialogs}
                      </small>
                    )}
                  </span>
                  <ChevronRight size={17} />
                </button>
              ))}
            </section>
          )}
          {!list?.length && !alerts?.length && (
            <section>
              {view === "mine"
                ? "Вы пока не записались на мероприятия."
                : "Здесь пока нет сообщений."}
            </section>
          )}
        </>
      )}
    </div>
  );
}
