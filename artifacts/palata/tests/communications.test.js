import assert from "node:assert/strict";
import test from "node:test";
import webpush from "web-push";
import { selectAudience } from "../lib/pilot-communications.js";
import {
  pushPayload,
  validateSubscription,
  vapidConfig,
} from "../lib/pilot-alerts.js";
const users = [
  {
    number: "1",
    directions: ["a", "b"],
    regions: ["m"],
    sro: false,
    participation: { goals: ["training"] },
  },
  {
    number: "2",
    directions: ["b"],
    regions: ["s"],
    sro: true,
    contributions: ["Вебинар"],
  },
  {
    number: "3",
    directions: ["x"],
    regions: ["m"],
    sro: true,
    contributions: ["Вебинар"],
  },
];
const numbers = (filter) => selectAudience(users, filter).map((u) => u.number);
test("One copy per matched participant, combine groups and exclude recipients", () => {
  assert.deepEqual(
    numbers({ mode: "group", directions: ["a", "b"], regions: ["m"] }),
    ["1"],
  );
  assert.deepEqual(
    numbers({ mode: "group", sro: ["yes"], directions: ["b"] }),
    ["2"],
  );
  assert.deepEqual(numbers({ mode: "all", exclude: ["3"] }), ["1", "2"]);
  assert.deepEqual(numbers({ mode: "individual", include: ["1", "1"] }), ["1"]);
});
test("Training and speaking are independent", () => {
  assert.deepEqual(numbers({ mode: "group", goals: ["training"] }), ["1"]);
  assert.deepEqual(numbers({ mode: "group", contributions: ["Вебинар"] }), [
    "2",
    "3",
  ]);
});
test("Never broaden an empty or unknown filter", () => {
  for (const f of [
    { mode: "group" },
    { mode: "individual", include: [] },
    { mode: "group", regions: "m" },
    { mode: "group", region: ["m"] },
  ])
    assert.throws(() => numbers(f));
  assert.deepEqual(numbers({ mode: "group", regions: ["other"] }), []);
});
const { publicKey, privateKey } = webpush.generateVAPIDKeys();
const sample = {
  endpoint: "https://fcm.googleapis.com/fcm/send/dummy",
  keys: { auth: Buffer.alloc(16).toString("base64url"), p256dh: publicKey },
};
test("Push registration requires a supported provider, keys and explicit topics", () => {
  assert.equal(validateSubscription(sample, ["orders"])[0], sample.endpoint);
  for (const endpoint of [
    "https://example.invalid/",
    "http://fcm.googleapis.com/test",
    "https://fcm.googleapis.com.invalid/example",
  ])
    assert.throws(() =>
      validateSubscription({ ...sample, endpoint }, ["orders"]),
    );
  for (const topics of [[], ["unknown"]])
    assert.throws(() => validateSubscription(sample, topics));
  assert.throws(() => validateSubscription({ ...sample, keys: {} }, ["news"]));
});
test("Signed and encrypted notification without names or order data", () => {
  const config = vapidConfig({
    PALATA_VAPID_PUBLIC_KEY: publicKey,
    PALATA_VAPID_PRIVATE_KEY: privateKey,
    PALATA_VAPID_CONTACT: "mailto:test@example.invalid",
  });
  const payload = pushPayload({
    ...sample,
    title: "private",
    alert: "abc",
    topic: "orders",
    dedup: "invite:1",
    body: "private",
  });
  assert.equal(JSON.parse(payload).text, "Вам предложили заказ в ПСЭ");
  assert(!payload.includes("private"));
  assert(!payload.includes("googleapis"));
  const req = webpush.generateRequestDetails(sample, payload, {
    vapidDetails: config,
  });
  assert(!req.body.includes(Buffer.from(payload)));
  assert.match(req.headers.Authorization, /^vapid /);
  assert.equal(vapidConfig({}), null);
});
