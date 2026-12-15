import { useEffect, useState } from "react";
import { BadgeCheck, LockKeyhole, UserRound } from "lucide-react";
import "./ExpertProfile.css";
import {ParticipationForm,type Participant,type Answers} from "./Participation";

type Option = { id: string; name: string };
export type Account = {
  full_name: string;
  email: string;
  phone: string | null; sro_number?: string | null;
  experience_years: number | null;
  education: string | null;
  bio: string | null;
  business_trip_ready: boolean;
  accepts_requests: boolean;
  regions: string[];
  verified: string[];
  certificates: { number: string; valid_to: string | null; active: boolean }[];
};
type Profile = Participant & {
  number: string;
  formats: string[];
  remote: boolean;
  sro: boolean;
  other_direction?: string;
  extra_directions?: string[];
};
const flip = (values: string[], v: string) =>
  values.includes(v) ? values.filter((x) => x !== v) : [...values, v];
const matching = (items: Option[], q: string) =>
  items.filter((x) =>
    x.name
      .toLowerCase()
      .replaceAll("ё", "е")
      .includes(q.trim().toLowerCase().replaceAll("ё", "е")),
  );
const labels: Record<string, string> = {
  exam: "Выполнять экспертизы",
  review: "Готовить рецензии",
  joint: "Быть соисполнителем",
  complex: "Участвовать в комплексных экспертизах",
  chamber: "Брать заказы от ПСЭ",
};

export function OtherDirection({
  value,
  set,
}: {
  value: string | null;
  set: (v: string | null) => void;
}) {
  return (
    <div className="ep-other">
      <label>
        <input
          type="checkbox"
          checked={value !== null}
          onChange={(e) => set(e.target.checked ? "" : null)}
        />
        Другое
      </label>
      {value !== null && (
        <label>
          Укажите вид экспертизы
          <input
            required
            maxLength={240}
            pattern={".*\\S.*"}
            title="Введите название экспертизы"
            placeholder="Напишите название своими словами"
            value={value}
            onChange={(e) => set(e.target.value)}
          />
        </label>
      )}
    </div>
  );
}

export function ExpertProfile({
  account: a,
  profile: p,
  directions,
  regions,
  save,
  go,
}: {
  account: Account;
  profile: Profile | null;
  directions: Option[];
  regions: Option[];
  save: (data: Record<string, unknown>, done: () => void) => void;
  go: (next: string) => void;
}) {
  const [sroClaim,claim]=useState(!!a.sro_number),[sroNumber,number]=useState(a.sro_number||"");
  const [shareCredentials,share]=useState(p?.participation?.shareCredentials === true);
  const [answers,update]=useState<Answers>(p?.participation??{});
  const [contributions,setContributions]=useState(p?.contributions??[]);
  const [topics,setTopics]=useState(p?.topics??"");
  const [years, setYears] = useState(a.experience_years?.toString() ?? ""),
    [education, educate] = useState(a.education || ""),
    [bio, describe] = useState(a.bio || "");
  const [area, setArea] = useState(a.regions),
    [regionQuery, searchRegion] = useState(""),
    [query, search] = useState("");
  const [extras, more] = useState(
      (p?.extra_directions || []).filter((id) => !a.verified.includes(id)),
    ),
    [other, setOther] = useState<string | null>(p?.other_direction || null);
  const [trip, setTrip] = useState(a.business_trip_ready),
    [remote, setRemote] = useState(p?.remote ?? true),
    [accepts, setAccepts] = useState(a.accepts_requests),
    [work, setWork] = useState(p?.formats ?? ["exam"]);
  const [state, say] = useState(""),
    [error, warn] = useState("");
  const available = matching(
    directions.filter((o) => !a.verified.includes(o.id)),
    query,
  );
  const chosen = (list: Option[], ids: string[]) =>
    list.filter((o) => ids.includes(o.id));
  const verified = chosen(directions, a.verified);
  const dirty = state === "Изменения не сохранены";
  useEffect(() => {
    if (!dirty) return;
    const preventLoss = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener("beforeunload", preventLoss);
    return () => window.removeEventListener("beforeunload", preventLoss);
  }, [dirty]);
  const checks = [
    { id: "ep-regions", ok: !!area.length, hint: "Выберите хотя бы один регион работы." },
    { id: "ep-work", ok: !accepts || work.some(x => ["exam","review","joint","complex"].includes(x)),
      hint: "Выберите вид работы или отключите приём заказов." },
    { id: "participation-01", ok: !!answers.goals?.length, hint: "Отметьте, что вам интересно в сообществе." },
    { id: "participation-02", ok: !!(answers.declined || contributions.length || answers.committee?.length),
      hint: "Выберите формат участия или отметьте «Пока не готов»." },
  ];
  if (other !== null) checks.unshift({ id: "ep-other", ok: !!other.trim(), hint: "Укажите вид экспертизы." });
  if (sroClaim && !p?.sro) checks.unshift({ id: "ep-sro", ok: !!sroNumber.trim(), hint: "Укажите номер в реестре СРО." });
  const missing = checks.filter(item => !item.ok);
  const complete = checks.length - missing.length;
  return (
    <form
      className="ep-form"
      data-dirty={dirty}
      onInvalid={e => warn((e.target as HTMLInputElement).validationMessage)}
      onChange={e => {
        if (e.target instanceof HTMLInputElement && e.target.type === "search") return;
        say("Изменения не сохранены");
        warn("");
      }}
      onSubmit={(e) => {
        e.preventDefault();
        if (missing.length) {
          const { id, hint } = missing[0];
          warn(hint);
          const block = document.getElementById(id);
          const details = block?.querySelector("details");
          if (details) details.open = true;
          block?.focus({preventScroll: true});
          block?.scrollIntoView({block: "start"});
          return;
        }
        save(
          {
            action: "account", sroClaim,sroNumber,shareCredentials, participation:answers, contributions, topics,
            experience_years: years === "" ? null : Number(years),
            education,
            bio,
            regions: area,
            remote,
            business_trip_ready: trip,
            accepts_requests: accepts,
            formats: work,
            other_direction: other?.trim() || "",
            extra_directions: extras,
          },
          () => {
            say("Профиль сохранён");
            warn("");
          },
        );
      }}
    >
      <div className="ep-title">
        <div>
          <h2>{p ? "Мой профиль" : "Создайте профиль эксперта"}</h2>
          <p>
            {p
              ? "Здесь можно изменить сведения о себе и условия работы."
              : "Заполните анкету, чтобы получать заказы и участвовать в жизни сообщества."}
          </p>
        </div>
        {p && <span className="pc-tag">Эксперт № {p.number}</span>}
      </div>
      <section>
        <div className="ep-heading">
          <UserRound size={20} />
          <h2>Данные регистрации</h2>
        </div>
        <dl className="ep-info">
          {[
            ["ФИО", a.full_name],
            ["Электронная почта", a.email],
            ["Телефон", a.phone || "Не указан"],
          ].map(([label, v]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
        <div className="ep-private">
          <LockKeyhole size={15} /> В каталоге ваши имя и контакты скрыты. Они
          откроются второй стороне после подтверждения сотрудничества.
        </div>
      </section>
      <section>
        <div className="ep-heading">
          <BadgeCheck size={21} />
          <h2>Сертификаты и виды экспертиз</h2>
        </div>
        {a.certificates.map((c, i) => (
          <p key={i}>
            Сертификат ПСЭ № {c.number}
            {c.active && c.valid_to
              ? " · действует до " + c.valid_to.split("-").reverse().join(".")
              : " · требуется проверка"}
          </p>
        ))}

        {verified.length ? (
          <>
            <h3>Подтверждено по сертификатам</h3>
            <div className="ep-tags">
              {verified.map((v) => (
                <span key={v.id}>{v.name}</span>
              ))}
            </div>
          </>
        ) : (
          <p>
            Подтверждённых направлений пока нет. Чтобы получать заказы, нужен
            действующий сертификат ПСЭ.
          </p>
        )}
        <h3>Какими ещё видами экспертиз вы занимаетесь?</h3>
        <p>
          Дополнительные направления увидит координатор ПСЭ. Для подбора заказов
          используются подтверждённые направления.
        </p>
        <details>
          <summary>
            Выбрать из списка{extras.length ? " · " + extras.length : ""}
          </summary>
          <input
            type="search"
            aria-label="Поиск вида экспертизы"
            value={query}
            onChange={(e) => search(e.target.value)}
            placeholder="Найти вид экспертизы"
          />
          <div className="pc-checks ep-list">
            {available.map((o) => (
              <label key={o.id}>
                <input
                  type="checkbox"
                  checked={extras.includes(o.id)}
                  onChange={() => more(flip(extras, o.id))}
                />
                {o.name}
              </label>
            ))}
          </div>
          {!available.length && (
            <p>Если нужного вида нет, отметьте «Другое» и напишите название.</p>
          )}
        </details>
        {chosen(directions, extras).map((o) => (
          <button
            className="ps-picked"
            key={o.id}
            type="button"
            onClick={() => {
              more(flip(extras, o.id));
              say("Изменения не сохранены");
            }}
          >
            {o.name} ×
          </button>
        ))}
        <div id="ep-other" tabIndex={-1}><OtherDirection value={other} set={setOther} /></div>
      </section>
      <section id="ep-sro" tabIndex={-1}>
        <h2>Участие в СРО «ЦСЭ»</h2>
        {p?.sro ? <span className="pc-tag">Участник СРО «ЦСЭ»</span> : <>
          <label><input type="checkbox" checked={sroClaim} onChange={e=>claim(e.target.checked)}/>Я участник СРО «ЦСЭ»</label>
          {sroClaim && <label>Номер в реестре СРО «ЦСЭ»<input type="text" required maxLength={80} value={sroNumber} onChange={e=>number(e.target.value)}/></label>}
          <p>{sroClaim ? "После проверки номера в вашей карточке появится отметка «Участник СРО „ЦСЭ“»." : "Если вступите позже, отметьте это здесь."}</p>
        </>}
      </section>
      <section>
        <h2>Опыт и квалификация</h2>
        <label>
          Стаж экспертной работы, лет
          <input
            type="number"
            min={0}
            max={100}
            step={1}
            placeholder="Например, 12"
            value={years}
            onChange={(e) => setYears(e.target.value)}
          />
        </label>
        <label>
          Вуз, год окончания и специальность по диплому
          <textarea
            maxLength={1500}
            rows={2}
            value={education}
            onChange={(e) => educate(e.target.value)}
            placeholder="Например, МГУ, 2008, химия"
          />
        </label>
        <label>
          Профессиональный опыт
          <textarea
            maxLength={2000}
            value={bio}
            onChange={(e) => describe(e.target.value)}
            placeholder="Какие объекты исследуете, какими методами владеете, какие задачи решаете чаще всего"
          />
        </label>
      </section>
      <section>
        <h2>Документы и регалии</h2>
        <p>Расскажите о своих достижениях, чтобы коллегам было проще выбрать вас для совместной работы. Не указывайте ФИО, контакты и номера документов.</p>
        {(["docs","degree","honors"] as const).map((k,i)=><label key={k}>
          {["Дипломы о переподготовке, удостоверения и другие сертификаты","Учёная степень и учёное звание","Профессиональные достижения, награды и публикации"][i]}
          <textarea rows={2} maxLength={800} value={answers[k]||""} onChange={e=>update({...answers,[k]:e.target.value})}
          placeholder={["Для каждого документа укажите название, организацию и год выдачи","Например, доктор технических наук, профессор","Например, автор методики, 40 публикаций, лауреат отраслевой премии"][i]}/>
        </label>)}
        <label><input type="checkbox" checked={shareCredentials} onChange={e=>share(e.target.checked)}/>Показывать документы и регалии в моей карточке в каталоге коллег</label>
        <details className="profile-preview"><summary>Что увидят коллеги</summary>
         <p>Ваша специальность, регион, стаж, форматы работы, рейтинг и подтверждённый статус участника СРО «ЦСЭ». ФИО и контакты скрыты.</p>
         {shareCredentials ? <>
          <strong>Документы и регалии</strong>
          {[answers.docs,answers.degree,answers.honors].some(v=>v?.trim()) ?
            [answers.docs,answers.degree,answers.honors].map((v,i)=>v?.trim() && <p style={{whiteSpace:"pre-line"}} key={i}>{v}</p>) : <p>Пока ничего не указано.</p>}
          <small>Уникальные публикации могут раскрыть ваше имя. Уберите сведения, которыми вы не хотите делиться.</small>
         </> : <p>Документы и регалии скрыты от коллег.</p>}
         <p>Проверьте текст перед сохранением. Администраторы видят полную анкету.</p>
        </details>
      </section>
      <section id="ep-regions" tabIndex={-1}>
        <h2>Где вы работаете?</h2>
        <details open={!a.regions.length}><summary>Изменить регионы · {chosen(regions,area).map(r=>r.name).join(", ")||"Выберите регион"}</summary>
        <p>Отметьте один или несколько регионов.</p>
        {chosen(regions, area).map((x) => (
          <button
            type="button"
            className="ps-picked"
            key={x.id}
            onClick={() => {
              setArea(flip(area, x.id));
              warn("");
              say("Изменения не сохранены");
            }}
          >
            {x.name} ×
          </button>
        ))}
        {regions.length > 8 && (
          <input
            type="search"
            aria-label="Поиск региона"
            value={regionQuery}
            onChange={(e) => searchRegion(e.target.value)}
            placeholder="Найти регион"
          />
        )}
        <div className="pc-checks ep-list">
          {matching(regions, regionQuery).map((o) => (
            <label key={o.id}>
              <input
                type="checkbox"
                checked={area.includes(o.id)}
                onChange={() => setArea(flip(area, o.id))}
              />
              {o.name}
            </label>
          ))}
        </div>
        </details><hr />
        <label>
          <input
            type="checkbox"
            checked={remote}
            onChange={(e) => setRemote(e.target.checked)}
          />
          Работаю дистанционно
        </label>
        <label>
          <input
            type="checkbox"
            checked={trip}
            onChange={(e) => setTrip(e.target.checked)}
          />
          Готов выезжать в другие регионы
        </label>
      </section>
      <section id="ep-work" tabIndex={-1}>
        <h2>Какие заказы вам предлагать?</h2>
        <div className="pc-checks">
          {Object.entries(labels).map(([key, label]) => (
            <label key={key}>
              <input
                type="checkbox"
                checked={work.includes(key)}
                onChange={() => setWork(flip(work, key))}
              />
              {label}
            </label>
          ))}
        </div>
        <hr />
        <label>
          <input
            type="checkbox"
            checked={accepts}
            onChange={(e) => setAccepts(e.target.checked)}
          />
          Принимаю новые заказы
        </label>
        <p>
          Когда приём выключен, профиль скрыт от коллег и новые заказы не
          предлагаются. Текущие диалоги остаются доступны.
        </p>
      </section>
      <ParticipationForm {...{answers,update,contributions,setContributions,topics,setTopics}}/>
      {p && <div className="pc-actions">
        <a href="/pilot?tab=messages&settings=1">Настроить уведомления</a>
      </div>}
      <div className="ep-footer">
        <div className="ep-progress">
          <strong>Обязательные пункты · {complete} из {checks.length}</strong>
          <progress aria-label="Заполнение анкеты" value={complete} max={checks.length}/>
          {error ? <span role="alert">{error}</span> :
            <span role="status">{state || (p ? "Можно изменить ответы" : "Далее — настройка уведомлений")}</span>}
        </div>
        <button type="submit" className="primary">
          {p ? "Сохранить профиль" : "Сохранить и продолжить"}
        </button>
      </div>
    </form>
  );
}
