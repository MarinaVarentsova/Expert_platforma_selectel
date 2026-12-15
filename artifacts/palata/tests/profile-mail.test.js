import test from "node:test";
import assert from "node:assert/strict";
import { otherDirection } from "../lib/pilot-profile.js";
import { deliverInvite } from "../lib/pilot-mail.js";

test("Custom expertise is optional. Reject contacts and empty or oversized names", () => {
  assert.equal(otherDirection(undefined), "");
  assert.equal(
    otherDirection("  Экспертиза музейных коллекций  "),
    "Экспертиза музейных коллекций",
  );
  for (const input of ["  ", "test@example.invalid", "я".repeat(241), true])
    assert.throws(() => otherDirection(input));
});

const config = {
  NOTIFY_SERVICE_URL: "https://internal.invalid/",
  NOTIFY_INTERNAL_TOKEN: "fixture",
};
const invitation = {
  email: "test@example.invalid",
  alert: "12345678-1234-4123-8123-123456789abc",
  body: "private",
};
test("Invitation sends only routing fields and the notification category to the private service", async () => {
  await deliverInvite(invitation, config, async (url, o) => {
    assert.equal(url, "https://internal.invalid/api/notify");
    assert.equal(o.headers["x-internal-key"], config.NOTIFY_INTERNAL_TOKEN);
    assert.deepEqual(JSON.parse(o.body), {
      type: "pilot_invite",
      recipientEmail: invitation.email,
      alertId: invitation.alert,
      topic: "invite",
    });
    return Response.json({ accepted: 1, sent: true });
  });
});
test("Never treat a skipped notification, unconfirmed delivery or missing credentials as success", async () => {
  await assert.rejects(deliverInvite(invitation, {}));
  for (const response of [
    { accepted: 0 },
    { accepted: 1 },
    { sent: false, accepted: 1 },
  ])
    await assert.rejects(
      deliverInvite(invitation, config, async () => Response.json(response)),
    );
});
