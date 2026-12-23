import { type ReactNode } from "react";
import { profileIssue } from "../../lib/profile-visibility.js";
import survey from "../../lib/participation.json";

type Labels = Record<string, string>;
type Notes = keyof typeof survey.fields;
export type Answers = Partial<Record<Notes | "frequency" | "terms", string>> & {
  hiddenCredentials?: string[];
  notificationsPending?: boolean; shareCredentials?: boolean; declined?: boolean;
  goals?: string[];
  committee?: string[];
};
export type Participant = {
  education?: string; bio?: string;
  other_direction?: string;
  formats: string[];
  remote: boolean;
  topics?: string;
  contributions?: string[];
  participation?: Answers;
};
const work: Labels = {
  exam: "Выполнять экспертизы, в том числе по заказам коллег",
  review: "Рецензировать экспертные заключения",
  joint: "Быть соисполнителем по отдельной части заказа",
  complex:
    "Участвовать в комплексных исследованиях со специалистами других профилей",
  chamber: "Участвовать в проектах по обращениям ПСЭ",
};
export const authors = survey.contributions;
function choices(labels: Labels, values: string[]) {
  return values.map((v) => labels[v] || v).join(" · ");
}
function AnswersGroup({
  title,
  children,
  index,
  hint,
}: {
  title: string;
  children: ReactNode;
  index: string;
  hint: string;
}) {
  return (
    <section className="ps-block" id={"participation-" + index} tabIndex={-1}>
      <h2>
        <span>{index}</span>
        {title}
      </h2>
      <p>{hint}</p>
      {children}
    </section>
  );
}
function AnswersList({
  items,
  ids,
  set,
}: {
  items: Labels;
  ids: string[];
  set: (values: string[]) => void;
}) {
  return (
    <div className="ps-choices">
      {Object.entries(items).map(([id, text]) => (
        <label key={id}>
          <input
            type="checkbox"
            checked={ids.includes(id)}
            onChange={(e) =>
              set(e.target.checked ? [...ids, id] : ids.filter((v) => v !== id))
            }
          />
          {text}
        </label>
      ))}
    </div>
  );
}
export function PrivateNote({value}:{value?:string}) {
  const reason=profileIssue(value);
  return reason ? <span role="status" style={{display:"block",background:"#fff5df",color:"#734600",padding:10,borderRadius:10}}>
    {reason} Ответ виден только вам и сотрудникам ПСЭ. Можно сохранить без изменений.
  </span> : null;
}
export function ParticipationForm({answers, update, contributions, setContributions, topics, setTopics}:{
 answers:Answers; update:(v:Answers)=>void; contributions:string[]; setContributions:(v:string[])=>void; topics:string; setTopics:(v:string)=>void
}) {
  const notes = (key: Notes, example: string) => (
    <label>
      {survey.fields[key]}
      <textarea
        style={profileIssue(answers[key]) ? {borderColor:"#ac6a00"} : undefined}
        rows={2}
        maxLength={800}
        value={answers[key] || ""}
        placeholder={example}
        onChange={(e) => update({ ...answers, [key]: e.target.value })}
      />
      <PrivateNote value={answers[key]}/>
    </label>
  );
  const select = (key: "frequency" | "terms", name: string) => (
    <label>
      {name}
      <select
        value={answers[key] || ""}
        onChange={(e) => update({ ...answers, [key]: e.target.value })}
      >
        <option value="">Пока не определился</option>
        {survey[key].map((v) => (
          <option key={v}>{v}</option>
        ))}
      </select>
    </label>
  );
  return (
    <div className="ps-form">
      <h2>Интересы и участие в сообществе</h2>
      <p>Ответы видит только команда ПСЭ. Обязательны два ответа — об интересах и готовности участвовать. Остальные подробности по желанию.</p>
      <AnswersGroup
        index="01"
        title="Что вам интересно помимо выполнения заказов? *"
        hint="Координатор ПСЭ увидит ваши интересы. В каталоге коллег они не появятся."
      >
        <AnswersList
          items={survey.goals}
          ids={answers.goals ?? []}
          set={(goals) => update({...answers, goals: goals.at(-1)==="workOnly" ? ["workOnly"] : goals.filter(k=>k!=="workOnly")})}
        />
        {notes(
          "learning",
          "Например, хочу разобрать типичные ошибки в расчётах ущерба.",
        )}
      </AnswersGroup>
      <AnswersGroup
        index="02"
        title="Как вы готовы участвовать в жизни сообщества экспертов? *"
        hint="Координатор сможет пригласить вас в образовательные и редакционные проекты. Выбор формата ни к чему не обязывает."
      >
        <label><input type="checkbox" checked={!!answers.declined} onChange={e=>{
          update({...answers,declined:e.target.checked,committee:[]}); setContributions([])
        }}/>Пока не готов участвовать в проектах ПСЭ</label>
        <AnswersList
          items={authors}
          ids={contributions}
          set={v=>{setContributions(v);update({...answers,declined:false})}}
        />
        {contributions.length>0 && <><label>
          Какие темы вы можете предложить? Для кого они будут полезны?
          <textarea
            rows={3}
            maxLength={800}
            style={profileIssue(topics) ? {borderColor:"#ac6a00"} : undefined}
            value={topics}
            onChange={(e) => setTopics(e.target.value)}
            placeholder="Например, вебинар для начинающих экспертов о том, как обосновать выбор методики."
          />
          <PrivateNote value={topics}/>
        </label>
        {notes(
          "experience",
          "Расскажите, что уже делали или что хотели бы попробовать впервые.",
        )}
        </>}
      </AnswersGroup>
      {!answers.declined && <><AnswersGroup
        index="03"
        title="Как вы готовы участвовать в аттестации экспертов?"
        hint="Можно предложить свою кандидатуру и отметить конкретные задачи. Состав аттестационного органа ПСЭ утверждает отдельно."
      >
        <AnswersList
          items={survey.committee}
          ids={answers.committee ?? []}
          set={(committee) => update({ ...answers, declined:false, committee })}
        />
        {notes(
          "attestation",
          "Укажите специализацию и опыт оценки работ других экспертов.",
        )}
      </AnswersGroup>
      <AnswersGroup
        index="04"
        title="На каких условиях вам удобно участвовать?"
        hint="Укажите пожелания к образовательным и профессиональным проектам ПСЭ. Стоимость экспертизы обсуждается отдельно по каждому заказу."
      >
        <div className="pc-grid">
          {select("frequency", "Как часто вы готовы участвовать?")}
          {select("terms", "Условия участия")}
        </div>
        {notes(
          "other",
          "Можно предложить собственный формат или совместный проект.",
        )}
      </AnswersGroup>
      </>}
    </div>
  );
}
export function answerRows(card: Participant) {
  const a = card.participation ?? {};
  const fields = [
    ["Образование",card.education],["Практика",card.bio],
    [survey.fields.degree,a.degree],[survey.fields.docs,a.docs],[survey.fields.honors,a.honors],
    ["Интересы", choices(survey.goals, a.goals ?? [])],
    ["Хочет изучить", a.learning],
    ["Берёт в работу", choices(work, card.formats)],
    ["Задачи и специализация", a.work],
    ["Готовность к проектам", a.declined ? "Пока не готов" : choices(authors, card.contributions ?? [])],
    ["Предлагает темы", card.topics],
    ["Опыт выступлений и публикаций", a.experience],
    ["Аттестация", choices(survey.committee, a.committee ?? [])],
    ["Специальности для аттестации", a.attestation],
    ["Как часто", a.frequency],
    ["Условия", a.terms],
    ["Другие идеи", a.other],
  ];
  return fields;
}
export function CoordinatorAnswers({ card }: { card: Participant }) {
  const fields = answerRows(card);
  return (
    <dl className="ps-answers">
      {fields
        .filter(([, v]) => !!v)
        .map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
    </dl>
  );
}
export function matchesSurvey(c: Participant, key: string, query: string) {
  const a = c.participation ?? {};
  const keys = [
    ...(a.goals ?? []).map((k) => "goal/" + k),
    ...(a.committee ?? []).map((k) => "committee/" + k),
    ...(c.contributions ?? []).map((k) => "author/" + k),
  ];
  const terms = [
    c.topics,c.education,c.bio,a.degree,a.docs,a.honors,
    c.other_direction,
    a.work,
    a.experience,
    a.learning,
    a.attestation,
    a.other,
    a.terms,
    a.frequency,
  ]
    .join(" ")
    .toLocaleLowerCase("ru");
  return (
    (!key || keys.includes(key)) &&
    terms.includes(query.trim().toLocaleLowerCase("ru"))
  );
}
export function SurveyFilter({
  value,
  set,
}: {
  value: string;
  set: (s: string) => void;
}) {
  const group = (name: string, key: string, items: Labels) => (
    <optgroup label={name}>
      {Object.entries(items).map(([id, v]) => (
        <option key={id} value={key + "/" + id}>
          {v}
        </option>
      ))}
    </optgroup>
  );
  return (
    <select
      aria-label="Интересы и готовность"
      value={value}
      onChange={(e) => set(e.target.value)}
    >
      <option value="">Все интересы и форматы участия</option>
      {group("Интересы", "goal", survey.goals)}
      {group("Обучение и публикации", "author", authors)}
      {group("Аттестация", "committee", survey.committee)}
    </select>
  );
}
