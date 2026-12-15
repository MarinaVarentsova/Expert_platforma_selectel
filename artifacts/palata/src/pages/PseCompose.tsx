import { useState } from "react";
import survey from "../../lib/participation.json";
import { call } from "@/components/PseBell";
type Option = { id: string; name: string };
type Filter = { mode: string; [key: string]: string | string[] };
export type Directory = {
  cards: { number: string; internal_name?: string }[];
  directions: Option[];
  regions: Option[];
};
export type Content = {
  title: string;
  body: string;
  kind: string;
  replies: boolean;
  speaker?: string;
  starts?: string;
  join?: string;
  capacity?: number;
  duration?: number;
  label?: string;
  url?: string;
  expires?: string;
};
export type Draft = {
  id: string;
  revision: number;
  content: Content;
  audience: Filter;
};
export const stamp = (v?: string) =>
  v
    ? new Date(v).toLocaleString("ru-RU", {
        timeZone: "Europe/Moscow",
        dateStyle: "long",
        timeStyle: "short",
      }) + " мск"
    : "";
export const local = (v?: string) =>
  v ? new Date(+new Date(v) + 10800000).toISOString().slice(0, 16) : "";
export const utc = (v: string) =>
  v ? new Date(v + ":00+03:00").toISOString() : "";
export const labels: Record<string, string> = {
  news: "Объявление",
  events: "Мероприятие",
  personal: "Личное сообщение",
};
const rows = (xs: Option[]) =>
  Object.fromEntries(xs.map((x) => [x.id, x.name]));
const same = (xs: string[]) => Object.fromEntries(xs.map((x) => [x, x]));
export function Compose({
  d,
  draft,
  to,
  done,
}: {
  d: Directory;
  draft?: Draft;
  to?: string[];
  done: (s: string) => void;
}) {
  const [id] = useState(() => draft?.id || crypto.randomUUID());
  const [content, edit] = useState<Content>(
    draft?.content ?? {
      kind: to?.length === 1 ? "personal" : "events",
      title: "",
      body: "",
      duration: 60,
      replies: true,
    },
  );
  const [filter, set] = useState<Filter>(
    draft?.audience ??
      (to ? { mode: "individual", include: to } : { mode: "group" }),
  );
  const [preview, show] = useState<{
      numbers: string[];
      digest: string;
      content: Content;
    }>(),
    [error, say] = useState(""),
    [busy, wait] = useState(false);
  const groups: [string, string, Record<string, string>][] = [
    ["directions", "Направления экспертизы", rows(d.directions)],
    ["regions", "Регионы", rows(d.regions)],
    ["sro", "Участие в СРО «ЦСЭ»", { yes: "Подтверждено", no: "Не подтверждено" }],
    [
      "formats",
      "Форматы работы",
      {
        exam: "Экспертизы",
        review: "Рецензии",
        joint: "Соисполнение",
        complex: "Комплексные исследования",
        chamber: "Проекты ПСЭ",
      },
    ],
    ["goals", "Что хотят получать участники", survey.goals],
    ["contributions", "В чём готовы участвовать", survey.contributions],
    ["committee", "Участие в аттестации", survey.committee],
    ["frequency", "Как часто готовы участвовать", same(survey.frequency)],
    ["terms", "Условия участия", same(survey.terms)],
  ];
  const people = Object.fromEntries(
    d.cards.map((c) => [c.number, "№ " + c.number + " · " + c.internal_name]),
  );
  function update(data: Partial<Content>) {
    edit({ ...content, ...data });
    show(undefined);
    say("");
  }
  const change = (f: Filter) => {
    set(f);
    show(undefined);
    say("");
  };
  const options = (k: string, values: Record<string, string>) => {
    const list = (filter[k] || []) as string[];
    return (
      <div className="pse-choices">
        {Object.entries(values).map(([v, label]) => (
          <label key={v}>
            <input
              type="checkbox"
              checked={list.includes(v)}
              onChange={() =>
                change({
                  ...filter,
                  [k]: list.includes(v)
                    ? list.filter((x) => x !== v)
                    : [...list, v],
                })
              }
            />
            {label}
          </label>
        ))}
      </div>
    );
  };
  async function save(action: string) {
    if (
      action === "publish" &&
      (!preview?.numbers.length ||
        !confirm(
          "Отправить сообщение ПСЭ? Получателей — " +
            preview.numbers.length +
            ".",
        ))
    )
      return;
    wait(true);
    say("");
    try {
      const result = await call<{
        digest: string;
        numbers: string[];
        total: number;
        content: Content;
      }>({
        action,
        id,
        revision: draft?.revision,
        content,
        filter,
        digest: preview?.digest,
      });
      if (action === "preview") show(result);
      else
        done(
          action === "draft"
            ? "Черновик сохранён"
            : "Сообщение отправлено. Получателей — " + result.total,
        );
    } catch (e) {
      show(undefined);
      say((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <fieldset disabled={busy}>
      <section>
        <h2>{draft ? "Изменить черновик" : "Новое сообщение ПСЭ"}</h2>
        <div className="pc-grid">
          <label>
            Тип сообщения
            <select
              value={content.kind}
              onChange={(e) => update({ kind: e.target.value })}
            >
              {Object.entries(labels).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label>
            Заголовок
            <input
              value={content.title}
              maxLength={140}
              onChange={(e) => update({ title: e.target.value })}
            />
          </label>
        </div>
        <label>
          Текст сообщения
          <textarea
            value={content.body}
            maxLength={5000}
            onChange={(e) => update({ body: e.target.value })}
          />
        </label>
        {content.kind === "events" ? (
          <div className="pc-grid">
            <label>
              Ведущий
              <input
                value={content.speaker || ""}
                onChange={(e) => update({ speaker: e.target.value })}
              />
            </label>
            <label>
              Начало по Москве
              <input
                type="datetime-local"
                value={local(content.starts)}
                onChange={(e) => update({ starts: utc(e.target.value) })}
              />
            </label>
            <label>
              Длительность в минутах
              <input
                type="number"
                min={1}
                max={1440}
                value={content.duration || ""}
                onChange={(e) => update({ duration: +e.target.value })}
              />
            </label>
            <label>
              Количество мест
              <input
                type="number"
                min={1}
                placeholder="Без ограничений"
                value={content.capacity || ""}
                onChange={(e) => update({ capacity: +e.target.value })}
              />
            </label>
            <label>
              Ссылка для записавшихся
              <input
                type="url"
                placeholder="https://"
                value={content.join || ""}
                onChange={(e) => update({ join: e.target.value })}
              />
            </label>
          </div>
        ) : (
          <div className="pc-grid">
            <label>
              Подпись кнопки
              <input
                value={content.label || ""}
                onChange={(e) => update({ label: e.target.value })}
              />
            </label>
            <label>
              Ссылка для перехода
              <input
                type="url"
                placeholder="https://"
                value={content.url || ""}
                onChange={(e) => update({ url: e.target.value })}
              />
            </label>
            <label>
              Актуально до, мск
              <input
                type="datetime-local"
                value={local(content.expires)}
                onChange={(e) => update({ expires: utc(e.target.value) })}
              />
            </label>
          </div>
        )}
        {content.kind !== "personal" && (
          <label>
            <input
              type="checkbox"
              checked={content.replies}
              onChange={(e) => update({ replies: e.target.checked })}
            />
            Разрешить личные ответы в ПСЭ
          </label>
        )}
      </section>
      <section>
        <h2>Кому отправить</h2>
        <div className="pc-actions">
          {Object.entries({
            all: "Все активные эксперты",
            group: "По критериям",
            individual: "Выбрать участников",
          }).map(([mode, label]) => (
            <button
              key={mode}
              aria-pressed={filter.mode === mode}
              className={filter.mode === mode ? "primary" : ""}
              onClick={() => change({ mode })}
            >
              {label}
            </button>
          ))}
        </div>
        {filter.mode === "group" && (
          <>
            <p>
              В каждом разделе достаточно одного совпадения. Участник должен
              подходить под каждый выбранный раздел.
            </p>
            {groups.map(([k, label, values]) => (
              <details key={k}>
                <summary>
                  {label} · {filter[k]?.length || 0}
                </summary>
                {options(k, values)}
              </details>
            ))}
          </>
        )}
        {filter.mode === "individual" && options("include", people)}
        <p>
          В итоговый список войдут только эксперты с действующим доступом.
          Каждый получит одну копию.
        </p>
        <details>
          <summary>
            Исключить из отправки · {filter.exclude?.length || 0}
          </summary>
          {options("exclude", people)}
        </details>
        <div className="pc-actions">
          <button onClick={() => save("draft")}>Сохранить черновик</button>
          <button className="primary" onClick={() => save("preview")}>
            Проверить перед отправкой
          </button>
        </div>
        {error && (
          <p role="alert" className="pc-alert">
            {error}
          </p>
        )}
        {preview && (
          <div className="pc-note">
            <h2>Предпросмотр · Получателей — {preview.numbers.length}</h2>
            <strong>{preview.content.title}</strong>
            <p className="pse-text">{preview.content.body}</p>
            {preview.content.starts && (
              <p>
                {stamp(preview.content.starts)} · {preview.content.duration} мин
                · {preview.content.speaker}
              </p>
            )}
            {preview.content.url && (
              <p>
                {preview.content.label} · {preview.content.url}
              </p>
            )}
            {!preview.numbers.length ? (
              <p>Совпадений нет. Измените критерии или исключения.</p>
            ) : (
              <>
                <details>
                  <summary>Проверить список получателей</summary>
                  {preview.numbers.map((n) => (
                    <div key={n} className="pc-row">
                      {people[n]}
                      <button
                        onClick={() =>
                          change({
                            ...filter,
                            exclude: [...(filter.exclude || []), n],
                          })
                        }
                      >
                        Исключить
                      </button>
                    </div>
                  ))}
                </details>
                <button className="primary" onClick={() => save("publish")}>
                  Подтвердить отправку
                </button>
              </>
            )}
          </div>
        )}
      </section>
    </fieldset>
  );
}
