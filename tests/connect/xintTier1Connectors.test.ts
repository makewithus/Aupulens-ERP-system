import { describe, expect, it } from "vitest";
import { signForScheme } from "@/lib/integrations/webhookVerify";
import { getConnectConnector } from "@/lib/connect/connectors";
import { FIXTURE_CTX, loadFixtures, runDelivery } from "@/lib/connect/harness";
import { canonicalEventProblems } from "@/lib/connect/canonical";
import { idempotencyKey } from "@/lib/connect/postingRules";
import { isBusinessRelevantEmail } from "@/lib/connect/emailFilter";

describe("XINT Tier-1 Connect v2 connectors (Gmail, Outlook, IndiaMART, Slack/Teams)", () => {
  it("XINT-02 / XINT-03 (AC-XINT-02b): filters unrelated personal mail before raw/canonical storage", async () => {
    const gmail = getConnectConnector("gmail")!;
    const outlook = getConnectConnector("outlook")!;

    expect(isBusinessRelevantEmail({ from: "friend@gmail.com", to: "personal@company.com" }, ["vendor@acme.in"])).toBe(false);
    expect(isBusinessRelevantEmail({ from: "vendor@acme.in", to: "user@company.com" }, ["vendor@acme.in"])).toBe(true);
    expect(isBusinessRelevantEmail({ from: "unknown@gmail.com", to: "bills+acme@company.in" }, ["vendor@acme.in"])).toBe(true);

    const gFixtures = loadFixtures("gmail");
    expect(gFixtures.map((f) => f.file)).toContain("unrelated-personal-ignored.json");
    const personalDelivery = gFixtures.find((f) => f.file === "unrelated-personal-ignored.json")!;
    expect(runDelivery(gmail, { headers: {}, body: JSON.stringify(personalDelivery.delivery.body) })).toEqual([]);

    const gList = await gmail.list!(
      {
        tenantId: "t1",
        entityId: "t1",
        connectionId: "c1",
        credentials: {
          knownAddressesJson: JSON.stringify(["procurement@acmetraders.in"]),
          mockMessagesJson: JSON.stringify([
            { id: "m1", from: "procurement@acmetraders.in", to: "user@co.in", receivedAt: "2026-12-10T10:00:00.000Z" },
            { id: "m2", from: "friend@gmail.com", to: "personal@co.in", receivedAt: "2026-12-10T10:05:00.000Z", unrelatedPersonal: true },
          ]),
        },
      },
      "messages",
    );
    expect(gList.items.map((x) => x.objectId)).toEqual(["m1"]);

    const oList = await outlook.list!(
      {
        tenantId: "t1",
        entityId: "t1",
        connectionId: "c2",
        credentials: {
          knownAddressesJson: JSON.stringify(["buyer@zenithmotors.in"]),
          mockMessagesJson: JSON.stringify([
            {
              id: "o1",
              from: { emailAddress: { address: "buyer@zenithmotors.in" } },
              toRecipients: [{ emailAddress: { address: "support@co.in" } }],
              receivedDateTime: "2026-12-10T10:30:00.000Z",
            },
            {
              id: "o2",
              from: { emailAddress: { address: "buddy@hotmail.com" } },
              toRecipients: [{ emailAddress: { address: "me@outlook.com" } }],
              receivedDateTime: "2026-12-10T10:35:00.000Z",
            },
          ]),
        },
      },
      "messages",
    );
    expect(oList.items.map((x) => x.objectId)).toEqual(["o1"]);
  });

  it("XINT-06 (AC-XINT-06a): IndiaMART push webhook and pull gap-fill produce the identical canonical idempotency key", async () => {
    const im = getConnectConnector("indiamart")!;
    const leadPayload = {
      UNIQUE_QUERY_ID: "2678901234",
      QUERY_TYPE: "W",
      QUERY_TIME: "2026-12-10T11:00:00.000Z",
      SENDER_NAME: "Ramesh Kumar",
      SENDER_MOBILE: "+919876543210",
      SENDER_EMAIL: "ramesh@punemetals.in",
      SENDER_CITY: "Pune",
      SENDER_STATE: "Maharashtra",
      QUERY_PRODUCT_NAME: "SS 304 Seamless Pipes 50mm",
      QTY: "250 Meters",
    };

    const rawBody = JSON.stringify({ CODE: 200, RESPONSE: leadPayload });
    const sig = signForScheme("hmac_sha256_hex", rawBody, "im_secret_123");
    expect(im.verify({ headers: { "x-indiamart-signature": sig }, body: rawBody }, ["im_secret_123"]).valid).toBe(true);
    expect(im.verify({ headers: { "x-indiamart-signature": "bad" }, body: rawBody }, ["im_secret_123"]).valid).toBe(false);

    const [fromPush] = runDelivery(im, { headers: {}, body: rawBody }, FIXTURE_CTX);
    const pulled = await im.list!(
      { tenantId: FIXTURE_CTX.tenantId, entityId: FIXTURE_CTX.entityId, connectionId: FIXTURE_CTX.connectionId, credentials: { mockPullLeadsJson: JSON.stringify([leadPayload]) } },
      "leads",
    );
    expect(pulled.items).toHaveLength(1);
    const [fromPull] = im.normalize(pulled.items[0], FIXTURE_CTX);

    expect(canonicalEventProblems(fromPush)).toEqual([]);
    expect(canonicalEventProblems(fromPull)).toEqual([]);
    expect(idempotencyKey(fromPush)).toBe(idempotencyKey(fromPull));
    expect(fromPush.fields.qtyNumeric).toBe(250);
  });

  it("XINT-01 (AC-XINT-01a/b): Slack/Teams routine approval succeeds with web-parity audit, while sensitive approval requires Aupulens sign-in", async () => {
    const st = getConnectConnector("slack_teams")!;
    const routineBody = JSON.stringify({
      type: "approval_action",
      actionId: "act_1",
      workItemId: "wi_1",
      surface: "slack",
      decision: "approve",
      sensitivity: "routine",
      actorUserId: "u1",
      occurredAt: "2026-12-10T11:30:00.000Z",
    });
    const sig = signForScheme("hmac_sha256_hex", routineBody, "slack_sec");
    expect(st.verify({ headers: { "x-slack-signature": sig }, body: routineBody }, ["slack_sec"]).valid).toBe(true);

    const routineAct = await st.act!(
      { tenantId: "t1", entityId: "t1", connectionId: "c1", credentials: {} },
      { action: "approvals.write", idempotencyKey: "k-routine", input: { workItemId: "wi_1", decision: "approve", sensitivity: "routine" } },
    );
    expect(routineAct.ok).toBe(true);
    expect(routineAct.providerId).toContain("inbox.decide:wi_1");

    const sensitiveWithoutAuth = await st.act!(
      { tenantId: "t1", entityId: "t1", connectionId: "c1", credentials: {} },
      { action: "approvals.write", idempotencyKey: "k-sens", input: { workItemId: "wi_sensitive", decision: "approve", sensitivity: "sensitive", aupulensSessionVerified: false } },
    );
    expect(sensitiveWithoutAuth.ok).toBe(false);
    expect(sensitiveWithoutAuth.error).toMatch(/WEB_AUTH_REQUIRED/);

    const [ev] = runDelivery(
      st,
      {
        headers: {},
        body: JSON.stringify({
          type: "approval_action",
          actionId: "act_sens",
          workItemId: "wi_sensitive",
          surface: "teams",
          decision: "approve",
          sensitivity: "sensitive",
          aupulensSessionVerified: false,
          occurredAt: "2026-12-10T11:35:00.000Z",
        }),
      },
      FIXTURE_CTX,
    );
    expect(ev.fields.requiresWebAuth).toBe(true);
    expect(ev.fields.surface).toBe("teams");
  });
});

