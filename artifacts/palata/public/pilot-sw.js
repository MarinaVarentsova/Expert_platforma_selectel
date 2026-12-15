// No navigation interception or caching of personal data.
self.addEventListener("install", (e) => e.waitUntil(self.skipWaiting()));
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("push", (e) => e.waitUntil(receive(e.data?.json())));
async function receive(data) {
  if (!/^[a-f0-9-]{36}$/i.test(data?.id)) return;
  const current = await self.registration.pushManager.getSubscription();
  if (!current) return;
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(current.endpoint),
  );
  if (
    Array.from(new Uint8Array(hash), (n) =>
      n.toString(16).padStart(2, "0"),
    ).join("") !== data.device
  )
    return;
  await self.registration.showNotification("ПСЭ", {
    body: data.text,
    tag: "pse-" + data.group,
    data: { id: data.id },
    icon: "/logo.jpg",
  });
  for (const tab of await self.clients.matchAll({ type: "window" }))
    tab.postMessage({ type: "pse-update" });
}
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const id = e.notification.data?.id;
  if (/^[a-f0-9-]{36}$/i.test(id))
    e.waitUntil(self.clients.openWindow("/pilot?tab=messages&alert=" + id));
});
