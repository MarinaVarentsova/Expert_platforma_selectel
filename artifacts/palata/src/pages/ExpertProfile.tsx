import { useEffect, useState, useRef } from "react";
import { BadgeCheck, LockKeyhole, UserRound } from "lucide-react";
import "./ExpertProfile.css";
import { flushSync } from "react-dom";
import { credentialKeys as credentials, profileIssue } from "../../lib/profile-visibility.js";
import {PrivateNote, ParticipationForm,type Participant,type Answers} from "./Participation";

type Option = { id: string; name: string };
type Draft = {
  answers: Answers; contributions: string[]; topics: string; area: string[]; extras: string[];
  years:string; education:string; bio:string; other:string|null; sroNumber:string;
  sroClaim:boolean; shareCredentials:boolean; remote:boolean; accepts:boolean; trip:boolean; work:string[];
};
export type Account = {
  draft?: Draft | null; draftRevision?: string|null; draftEnabled?:boolean;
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
  privateAnswer = false,
}: {
  privateAnswer?: boolean;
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
            style={privateAnswer && profileIssue(value) ? {borderColor:"#ac6a00"} : undefined}
            maxLength={240}
            pattern={".*\\S.*"}
            title="Введите название экспертизы"
            placeholder="Напишите название своими словами"
            value={value}
            onChange={(e) => set(e.target.value)}
          />
          {privateAnswer && <PrivateNote value={value}/>}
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
  save, saveDraft,
  go,
}: {
  account: Account;
  profile: Profile | null;
  directions: Option[];
  regions: Option[];
  save: (data: Record<string, unknown>, done: (revision?:string) => void) => Promise<void>;
  saveDraft: (data:Draft,revision:string|null)=>Promise<{revision:string}>;
  go: (next: string) => void;
}) {
  const initial=useRef(a.draft).current;
  const [sroClaim,claim]=useState(initial?.sroClaim ?? (!!a.sro_number)),[sroNumber,number]=useState(initial?.sroNumber ?? (a.sro_number||""));
  const [shareCredentials,share]=useState(initial?.shareCredentials ?? (p?.participation?.shareCredentials === true));
  const [answers,update]=useState<Answers>(initial?.answers ?? (p?.participation??{}));
  const [contributions,setContributions]=useState(initial?.contributions ?? (p?.contributions??[]));
  const [topics,setTopics]=useState(initial?.topics ?? (p?.topics??""));
  const [years, setYears] = useState(initial?.years ?? (a.experience_years?.toString() ?? "")),
    [education, educate] = useState(initial?.education ?? (a.education || "")),
    [bio, describe] = useState(initial?.bio ?? (a.bio || ""));
  const [area, setArea] = useState(initial?.area ?? (a.regions)),
    [regionQuery, searchRegion] = useState(""),
    [query, search] = useState("");
  const [extras, more] = useState(
      (initial?.extras ?? (p?.extra_directions || [])).filter((id) => !a.verified.includes(id)),
    ),
    [other, setOther] = useState<string | null>(initial ? initial.other : p?.other_direction || null);
  const [trip, setTrip] = useState(initial?.trip ?? (a.business_trip_ready)),
    [remote, setRemote] = useState(initial?.remote ?? (p?.remote ?? true)),
    [accepts, setAccepts] = useState(initial?.accepts ?? (a.accepts_requests)),
    [work, setWork] = useState(initial?.work ?? (p?.formats ?? ["exam"]));
  const [state, say] = useState(""),
    [error, warn] = useState("");
  const available = matching(
    directions.filter((o) => !a.verified.includes(o.id)),
    query,
  );
  const chosen = (list: Option[], ids: string[]) =>
    list.filter((o) => ids.includes(o.id));
  const verified = chosen(directions, a.verified);
  const data=JSON.stringify({answers, contributions,topics,area,extras,years,education,bio,other,sroNumber,
    sroClaim,shareCredentials,remote,accepts,trip,work});
  const rev=useRef(a.draftRevision??null);
  const latest=useRef(data);
  const [stored,remember]=useState(data);
  const last=useRef(data);
  const saving=useRef<Promise<void>|null>(null);
  const submitting=useRef(false);
  const [posting,post]=useState(false);
  const [failure,failed]=useState("");
  const [draftStatus,status]=useState(initial?"Черновик восстановлен":"");
  const dirty=data!==stored;
  const writer=useRef(saveDraft);
  writer.current=saveDraft;
  async function flush(){
    if(!a.draftEnabled || submitting.current || latest.current===last.current)return;
    if(saving.current)return saving.current;
    saving.current=(async()=>{
      while(!submitting.current && latest.current!==last.current){
        const text=latest.current;
        status("Сохраняем черновик…");
        try{
          const result=await writer.current(JSON.parse(text),rev.current);
          rev.current=result.revision;
          last.current=text;
          remember(text);
          failed("");
          status("Черновик сохранён");
        }catch(e){
          status("");
          failed(e instanceof Error && e.message.includes("изменил")?e.message:"Черновик не сохранён. Проверьте связь.");
          break;
        }
      }
    })().finally(()=>{saving.current=null});
    return saving.current;
  }
  useEffect(()=>{
    latest.current=data;
    if(data===last.current || !a.draftEnabled)return;
    status("Сохраняем черновик…");
    const timer=setTimeout(()=>void flush(),900);
    return ()=>clearTimeout(timer);
  },[data,a.draftEnabled]);
  useEffect(()=>{
    const now=()=>void flush();
    const hide=()=>{if(document.hidden)now()};
    window.addEventListener("online",now);
    window.addEventListener("pagehide",now);
    document.addEventListener("visibilitychange",hide);
    return ()=>{
      window.removeEventListener("online",now);
      window.removeEventListener("pagehide",now);
      document.removeEventListener("visibilitychange",hide);
    };
  },[a.draftEnabled]);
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
  const hidden = answers.hiddenCredentials ?? [];
  const issues = credentials.filter(k=>shareCredentials && !hidden.includes(k) && profileIssue(answers[k],a.full_name));
  const blocked = issues[0];
  const preview = credentials.filter(k=>!hidden.includes(k) && answers[k]?.trim());
  const fieldNames = {docs:"Дипломы и сертификаты",degree:"Учёная степень и звание",honors:"Достижения и публикации"};
  function hideAndSave(form: HTMLFormElement | null) {
    if (!form || submitting.current) return;
    flushSync(()=> {
      update({...answers,hiddenCredentials:[...hidden,...issues]});
      warn("");
    });
    form.requestSubmit();
  }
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
      onSubmit={async (e) => {
        e.preventDefault();
        if (blocked) {
          warn("Исправьте выделенный текст или скройте его от коллег.");
          const input = document.getElementById("credentials-"+blocked);
          input?.focus({preventScroll:true});
          input?.scrollIntoView({block:"center"});
          return;
        }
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
        if(submitting.current)return;
        submitting.current=true;
        post(true);
        try {
        await saving.current;
        await save(
          {draftRevision:rev.current,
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
          (revision) => {
            rev.current=revision??null;
            last.current=data;
            remember(data);
            status("");failed("");
            say("Профиль сохранён");
            warn("");
          },
        );
        } finally {
          submitting.current=false;
          post(false);
          void flush();
        }
      }}
    >
      <fieldset disabled={posting} className="ep-form ep-fields">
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
        <button type="submit" disabled={posting} className="primary ep-top-save">{posting?"Сохраняем…":p?"Сохранить профиль":"Сохранить и продолжить"}</button>
        <p className="ep-note">{a.draftEnabled?"Черновик сохраняется автоматически и виден только вам. ":""}{p?"Нажмите «Сохранить профиль», чтобы применить изменения.":"Чтобы завершить анкету, нажмите «Сохранить и продолжить»."}</p>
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
        <div id="ep-other" tabIndex={-1}><OtherDirection privateAnswer value={other} set={setOther} /></div>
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
        {credentials.map((k,i)=><div key={k}><label htmlFor={"credentials-"+k}>
          {["Дипломы о переподготовке, удостоверения и другие сертификаты","Учёная степень и учёное звание","Профессиональные достижения, награды и публикации"][i]}
          <textarea id={"credentials-"+k} aria-invalid={issues.includes(k)} aria-describedby={issues.includes(k)?"credentials-error-"+k:undefined}
          style={issues.includes(k)?{border:"2px solid #bd392b",background:"#fff8f6"}:undefined} rows={2} maxLength={800} value={answers[k]||""} onChange={e=>update({...answers,[k]:e.target.value})}
          placeholder={["Для каждого документа укажите название, организацию и год выдачи","Например, доктор технических наук, профессор","Например, автор методики, 40 публикаций, лауреат отраслевой премии"][i]}/>
        </label>
        {issues.includes(k) && <div id={"credentials-error-"+k} role="alert" style={{color:"#912318",padding:12,background:"#fff2ef",borderRadius:12}}>
          <p>{profileIssue(answers[k],a.full_name)} Исправьте текст или скройте {issues.length>1?"все выделенные поля":"это поле"} от коллег. Текст останется в анкете для вас и сотрудников ПСЭ.</p>
          <button type="button" className="primary" onClick={e=>hideAndSave(e.currentTarget.form)}>
            {issues.length>1?"Скрыть выделенные поля и сохранить":"Скрыть поле и сохранить"}
          </button>
        </div>}
        {shareCredentials && hidden.includes(k) && <div>
          <p>Поле скрыто от коллег. Текст доступен вам и сотрудникам ПСЭ.</p>
          <button type="button" onClick={()=>update({...answers,hiddenCredentials:hidden.filter(id=>id!==k)})}>Вернуть поле в карточку</button>
        </div>}
        </div>)}
        <label><input type="checkbox" checked={shareCredentials} onChange={e=>{share(e.target.checked);warn("");}}/>Показывать документы и регалии в моей карточке в каталоге коллег</label>
        <details className="profile-preview"><summary>Что увидят коллеги</summary>
         <p>Ваша специальность, регион, стаж, форматы работы, рейтинг и подтверждённый статус участника СРО «ЦСЭ». ФИО и контакты скрыты.</p>
         {blocked ? <p>Проверьте выделенное поле перед публикацией.</p> : shareCredentials ? <>
          <strong>Документы и регалии</strong>
          {preview.length ?
            preview.map(k=><p style={{whiteSpace:"pre-line"}} key={k}>{answers[k]}</p>) : <p>Нет открытых сведений.</p>}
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
      </fieldset>
      <div className="ep-footer">
        <div className="ep-progress">
          <strong>{blocked ? "Проверьте поле «"+fieldNames[blocked]+"»" : <>Обязательные пункты · {complete} из {checks.length}</>}</strong>
          <progress aria-label="Заполнение анкеты" value={complete} max={checks.length}/>
          {error ? <span role="alert">{error}</span> :
            failure && dirty ? <span role="alert">{failure} <button type="button" onClick={()=>void flush()}>Повторить</button></span> :
            <span role="status">{posting?"Сохраняем профиль…":dirty ? (a.draftEnabled?"Сохраняем черновик…":"Изменения не сохранены") : draftStatus || (state==="Профиль сохранён"?state:(p ? "Можно изменить ответы" : "Далее — настройка уведомлений"))}</span>}
        </div>
        <button type="submit" disabled={posting} className="primary">
          {blocked ? "Перейти к полю" : p ? "Сохранить профиль" : "Сохранить и продолжить"}
        </button>
      </div>
    </form>
  );
}
