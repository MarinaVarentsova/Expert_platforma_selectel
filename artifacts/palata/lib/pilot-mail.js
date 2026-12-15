// Only the queue worker supplies the recipient, from the signed-in account.
export async function deliverInvite(
  { email, alert, topic="invite" },
  env = process.env,
  request = fetch,
) {
  if (env.PSE_LIVE === "1") {
    const { sendAlert } = await import("./uni.js");
    return sendAlert({ email, alert, topic },env,request);
  }
  const base = env.NOTIFY_SERVICE_URL,
    token = env.NOTIFY_INTERNAL_TOKEN;
  if (!base || !token) throw new Error("mail configuration missing");
  if (!email || !alert)
    throw Object.assign(new Error("missing address"), { statusCode: 400 });
  const response = await request(base.replace(/\/$/, "") + "/api/notify", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-key": token },
    body: JSON.stringify({
      type: "pilot_invite",
      recipientEmail: email,
      alertId: alert, topic,
    }),
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.accepted !== 1 || data?.sent !== true)
    throw Object.assign(new Error("mail not accepted"), {
      statusCode: response.status,
    });
}
