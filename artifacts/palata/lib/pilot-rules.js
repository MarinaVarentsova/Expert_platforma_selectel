import survey from "./participation.json" with { type: "json" };
export class PilotError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}
export function need(ok, message = "Действие недоступно", status = 403) {
  if (!ok) throw new PilotError(message, status);
}
export function calendar(start, months = 3, now = new Date()) {
  const today = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Moscow",
  }).format(now);
  if (!start) return { today, start: null, end: null, phase: "pending" };
  const date = new Date(start + "T00:00:00Z");
  need(
    !isNaN(+date) &&
      date.toISOString().slice(0, 10) === start &&
      [3, 4, 5].includes(+months),
    "Проверьте настройки периода пилота",
    503,
  );
  const last = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + Number(months) + 1, 0),
  );
  last.setUTCDate(Math.min(date.getUTCDate(), last.getUTCDate()));
  const end = last.toISOString().slice(0, 10);
  return {
    today,
    start,
    end,
    phase: today < start ? "pending" : today < end ? "free" : "members",
  };
}
export const formats = [
  "exam",
  "review",
  "joint",
  "transfer",
  "chamber",
  "complex",
];
export const contributions = Object.keys(survey.contributions);
export function cleanParticipation(data) {
  need(
    data !== null && typeof data === "object" && !Array.isArray(data),
    "Проверьте ответы анкеты",
    400,
  );
  const result = {};
  for (const key of ["goals", "committee"]) {
    const values = data[key] ?? [];
    need(
      Array.isArray(values) &&
        values.every(
          (v) => typeof v === "string" && Object.hasOwn(survey[key], v),
        ),
      "Проверьте варианты ответа",
      400,
    );
    result[key] = [...new Set(values)];
  }
  for (const key of ["frequency", "terms"]) {
    const value = data[key] ?? "";
    need(
      value === "" || survey[key].includes(value),
      "Проверьте условия участия",
      400,
    );
    result[key] = value;
  }
  for (const key of Object.keys(survey.fields))
    result[key] = field(data[key], 800, 0, ["degree","docs","honors"].includes(key), survey.fields[key]);
  result.declined = data.declined === true;
  return result;
}
export const uuid = (v) =>
  typeof v === "string" &&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(v);
export function field(value, limit = 1000, min = 1, privateData = false, label = "") {
  const text =
    typeof value === "string"
      ? value
          .normalize("NFKC")
          .replace(/\p{Cf}/gu, "")
          .trim()
      : "";
  need(
    text.length >= min && text.length <= limit,
    label ? "Проверьте длину текста в поле «"+label+"»." : "Проверьте длину текста",
    400,
  );
  if (!privateData) {
    // Only ignore complete lists of specialty codes in questionnaire fields.
    const checked = label ? text.replace(/(?<![\d.+()-])(?<!\d\s)([1-9]\d?)\.[1-9]\d?(?:\s+\1\.[1-9]\d?){2,}(?![\d.+()-]|\s\d)/gu, " CODE ") : text;
    need(
      !/[@＠]|(?:https?:|www\.|t\.me|wa\.me|телеграм|ватсап)|[\p{L}\d-]+\s*\.\s*(?:ru|рф|com|org|net|pro|io|me)(?!\p{L})|(?:\d[\s()+.-]*){9}/iu.test(
        checked,
      ),
      label ? "В поле «"+label+"» уберите контакты, ссылки и длинные номера." : "Уберите телефоны, ссылки и адреса из текста. Контакты откроются после согласования.",
      400,
    );
  }
  return text;
}
export function checkCredentials(answers, surname) {
  for (const key of ["docs","degree","honors"]) {
    const label = survey.fields[key];
    const v = field(answers[key],800,0,true);
    need(!v || (!v.toLowerCase().split(/[^\p{L}-]+/u).includes(surname) &&
      !/(?:№|\bNo\.?\s*\d|номер\s*\d|#\s*\d|\d{9,})/iu.test(v)),
      "В поле «"+label+"» уберите ФИО и номера документов или отключите показ регалий и сохраните анкету.",400);
    field(v,800,0,false,label);
  }
}
export function checkOffer(price, due, today) {
  need(
    Number.isSafeInteger(price) && price >= 0 && price <= 2e9,
    "Укажите стоимость в рублях",
    400,
  );
  const d = new Date(due + "T00:00:00Z");
  need(
    !isNaN(+d) && d.toISOString().slice(0, 10) === due && due >= today,
    "Укажите актуальную дату сдачи",
    400,
  );
}
export function eligible(profile, period) {
  return (
    !!profile?.directions?.length && profile.participation?.notificationsPending !== true &&
    (period.phase === "free" || (period.phase === "members" && !!profile.sro))
  );
}
export function fits(p, j) {
  return (
    !!p?.accepts_requests &&
    p.user_id !== j.author_id &&
    p.user_id !== j.review_author &&
    j.directions.some((id) => p.directions.includes(id)) &&
    (j.region_id
      ? p.nationwide || p.business_trip_ready || p.regions.includes(j.region_id)
      : p.remote) &&
    (p.formats.includes(j.kind === "transfer" ? "exam" : j.kind) ||
      (j.kind === "joint" && p.formats.includes("complex"))) &&
    (j.source !== "chamber" || p.formats.includes("chamber"))
  );
}
// Each proposal invalidates the previous version. An explicit confirmation is
// required from both participants, including the one who wrote the proposal.
export function nextThread(t, author, b, today) {
  const a = b.action;
  need(b.revision === t.revision, "Условия изменились. Обновите диалог.", 409);
  const out = { ...t, revision: t.revision + 1 };
  if (a === "offer" && t.state === "talk") {
    checkOffer(b.price, b.due, today);
    return {
      ...out,
      price: b.price,
      due: b.due,
      author_ok: false,
      expert_ok: false,
    };
  }
  if (a === "confirm" && t.state === "talk") {
    checkOffer(t.price, t.due, today);
    const key = author ? "author_ok" : "expert_ok";
    need(!t[key], "Подтверждение уже сохранено", 409);
    out[key] = true;
    if (out.author_ok && out.expert_ok) out.state = "active";
  } else if (a === "decline" && t.state === "talk") out.state = "declined";
  else if (a === "deliver" && !author && t.state === "active")
    out.state = "delivered";
  else if (a === "revise" && author && t.state === "delivered")
    out.state = "active";
  else if (a === "finish" && author && t.state === "delivered")
    out.state = "done";
  else if (a === "cancel" && ["active", "delivered"].includes(t.state))
    out.state = "cancelled";
  else throw new PilotError("На этом этапе действие недоступно", 409);
  return out;
}
