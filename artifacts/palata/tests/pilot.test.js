import { test } from "node:test";
import assert from "node:assert/strict";
import {
  calendar,
  eligible,
  field,
  nextThread,
  fits,
} from "../lib/pilot-rules.js";

const date = "2026-12-14";
const during = calendar(date, 3, new Date("2026-12-13T21:00:00Z"));
const after = calendar(date, 3, new Date("2027-03-13T21:00:00Z"));
const profile = {
  user_id: "A",
  directions: ["auto", "writing"],
  sro: false,
  accepts_requests: true,
  regions: ["home"],
  remote: true,
  formats: ["exam", "review"],
};
const request = {
  author_id: "B",
  source: "external",
  directions: ["auto"],
  kind: "exam",
};
test("The pilot has one Moscow start, no implicit launch, and an exclusive end", () => {
  assert.equal(calendar(null).phase, "pending");
  assert.equal(
    calendar(date, 3, new Date("2026-12-13T20:59:59Z")).phase,
    "pending",
  );
  assert.equal(during.phase, "free");
  assert.equal(during.end, "2027-03-14");
  assert.equal(after.phase, "members");
  assert.equal(calendar(date, 4).end, "2027-04-14");
  assert.equal(calendar(date, 5).end, "2027-05-14");
  assert.equal(calendar("2026-11-30", 3).end, "2027-02-28");
  assert.throws(() => calendar("2026-02-31"));
});
test("Only confirmed membership opens new work after pilot, never replaces expertise", () => {
  assert(eligible(profile, during));
  assert(!eligible(profile, after));
  assert(eligible({ ...profile, sro: true }, after));
  assert(!eligible({ ...profile, sro: true, directions: [] }, during));
});
test("Matching respects task, region, travel, availability, conflict and source", () => {
  assert(fits(profile, request));
  assert(
    fits(profile, {
      ...request,
      directions: ["financial", "writing"],
      kind: "review",
    }),
  );
  assert(!fits(profile, { ...request, author_id: "A" }));
  assert(!fits(profile, { ...request, review_author: "A" }));
  assert(!fits(profile, { ...request, source: "chamber" }));
  assert(!fits(profile, { ...request, kind: "joint" }));
  assert(!fits({ ...profile, accepts_requests: false }, request));
  assert(!fits(profile, { ...request, region_id: "away" }));
  const national = { ...profile, nationwide: true, remote: false };
  assert(fits(national, { ...request, region_id: "away" }));
  assert(!fits(national, request));
  assert(!fits(national, { ...request, region_id: "away", directions: ["other"] }));
  assert(
    fits(
      { ...profile, business_trip_ready: true },
      { ...request, region_id: "away" },
    ),
  );
});
test("Contact markers rejected in public text and pre-agreement messages", () => {
  for (const text of [
    "user@example.org",
    "+7 999 000 00 00",
    "https://example.com",
    "t.me/example",
  ])
    assert.throws(() => field(text));
  assert.equal(field("Добрый день"), "Добрый день");
});
const offer = { action: "offer", price: 12000, due: "2027-01-11" };
const decide = (t, author, action) =>
  nextThread(
    t,
    author,
    {
      revision: t.revision,
      ...(typeof action === "string" ? { action } : action),
    },
    date,
  );
const first = decide({ state: "talk", revision: 0 }, true, offer);
const one = decide(first, false, "confirm");
const active = decide(one, true, "confirm");
test("Only two parties on the same current revision can agree", () => {
  assert.equal(one.state, "talk");
  assert.throws(() => decide(one, false, "confirm"));
  assert.throws(() => decide(one, true, { action: "confirm", revision: 1 }));
  assert.equal(active.state, "active");
  const revised = decide(one, true, { ...offer, price: 15000 });
  assert(!revised.author_ok && !revised.expert_ok);
  assert.equal(decide(revised, true, "confirm").state, "talk");
  assert.throws(() => decide(active, true, offer));
});
test("Work submission, revision and acceptance belong to the correct party", () => {
  assert.throws(() => decide(active, true, "deliver"));
  const delivered = decide(active, false, "deliver");
  assert.throws(() => decide(delivered, false, "finish"));
  assert.equal(decide(delivered, true, "revise").state, "active");
  const done = decide(delivered, true, "finish");
  assert.equal(done.state, "done");
  assert.throws(() => decide(done, true, "cancel"));
});
