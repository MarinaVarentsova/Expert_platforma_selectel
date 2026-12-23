// Shared by the profile form, server validation and directory response.
export const credentialKeys = ["docs", "degree", "honors"];
export function hasContact(text, profile = false) {
  const checked = profile ? text.replace(/(?<![\d.+()-])(?<!\d\s)([1-9]\d?)\.[1-9]\d?(?:\s+\1\.[1-9]\d?){2,}(?![\d.+()-]|\s\d)/gu, " CODE ") : text;
  return /[@＠]|(?:https?:|www\.|t\.me|wa\.me|телеграм|ватсап)|[\p{L}\d-]+\s*\.\s*(?:ru|рф|com|org|net|pro|io|me)(?!\p{L})|(?:\d[\s()+.-]*){9}/iu.test(checked);
}
export function profileIssue(value, fullName = "") {
  const text = (value || "").normalize("NFKC").replace(/\p{Cf}/gu,"").trim();
  if (!text) return "";
  const surname = fullName.trim().split(/\s+/)[0].toLowerCase();
  if (surname && text.toLowerCase().split(/[^\p{L}-]+/u).includes(surname))
    return "В тексте есть фамилия из вашего профиля.";
  if (fullName && /(?:№|\bNo\.?\s*\d|номер\s*\d|#\s*\d|\d{9,})/iu.test(text))
    return "В тексте может быть номер документа или телефона.";
  if (hasContact(text, true)) return "В тексте может быть контакт, ссылка или длинный номер.";
  return "";
}
export function visibleCredentials(answers) {
  if (answers?.shareCredentials !== true) return undefined;
  const hidden = answers.hiddenCredentials ?? [];
  if (!Array.isArray(hidden)) return undefined;
  const entries = credentialKeys.filter(k => !hidden.includes(k) && answers[k]);
  return entries.length ? Object.fromEntries(entries.map(k => [k, answers[k]])) : undefined;
}
