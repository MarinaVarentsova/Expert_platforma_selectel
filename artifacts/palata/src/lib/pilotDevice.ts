const key = "pse-push-device";
type Device = { id: string; owner: string };
export function device(): Device | undefined {
  try {
    return JSON.parse(localStorage.getItem(key) || "null") || undefined;
  } catch {
    return;
  }
}
export function saveDevice(d: Device) {
  localStorage.setItem(key, JSON.stringify(d));
}
export async function unlink(token?: string | null) {
  const d = device();
  if (!d) return;
  localStorage.removeItem(key);
  const revoke = token
    ? fetch("/api/palata/pilot/comms", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + token,
        },
        body: JSON.stringify({ action: "unsubscribe", device: d.id }),
        keepalive: true,
      }).catch(() => {})
    : null;
  try {
    const reg = await navigator.serviceWorker?.getRegistration("/pilot");
    if (reg?.active?.scriptURL === location.origin + "/pilot-sw.js") {
      for (const n of await reg.getNotifications())
        if (n.tag?.startsWith("pse-")) n.close();
      const s = await reg.pushManager.getSubscription();
      await s?.unsubscribe();
    }
  } catch {}
  await revoke;
}
