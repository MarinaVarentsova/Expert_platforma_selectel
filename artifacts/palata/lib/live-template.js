export function buildPilotInvite(appUrl        , alertId        ,topic="invite") {
  const base = new URL(appUrl);
  if (
    base.protocol !== "https:" ||
    !/^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.test(
      alertId,
    )
  )
    throw new Error("Invalid invitation link");
  const url = base.origin + "/pilot?tab=messages&amp;alert=" + alertId;
  const subjects                      ={
    invite:"Вам предложили заказ",market:"Новый заказ по вашему профилю",
    orders:"Обновление по заказу",chat:"Новое сообщение по заказу",
    personal:"Личное сообщение ПСЭ",events:"Новости мероприятия ПСЭ",
    news:"Новости сообщества",reminders:"Мероприятие начнётся в течение часа"
  };
  if(typeof topic!=="string" || !Object.prototype.hasOwnProperty.call(subjects,topic)) throw new Error("Invalid notification topic");
  const title=subjects[topic];
  return {
    subject: title+" · Площадка судебных экспертов",
    html:
      '<!doctype html><html lang="ru"><body style="margin:0;background:#f3f6fa;color:#173454;font:16px/1.55 Arial,sans-serif"><div style="margin:24px auto;padding:28px;max-width:530px;background:#fff;border-radius:14px">' +
      '<b>Площадка судебных экспертов</b><h1 style="font-size:23px">'+title+'</h1>' +
      "<p>Подробности доступны в вашем личном кабинете.</p>" +
      '<p><a href="' +
      url +
      '" style="display:inline-block;background:#104d97;color:white;padding:11px 19px;border-radius:8px;text-decoration:none">Открыть уведомление</a></p>' +
      '<p style="font-size:14px;color:#53677f">Вы получаете это письмо, потому что выбрали эту тему в настройках уведомлений. <a href="' +
      base.origin +
      '/pilot?tab=messages&amp;settings=1">Настроить уведомления</a></p></div></body></html>',
  };
}
