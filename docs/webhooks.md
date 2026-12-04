# Webhooks

UJIRA tells your server when a payout or a mandate changes, by sending a signed `POST` to an https endpoint you register. Each delivery is retried with backoff until your server answers with a 2xx, and every attempt is kept in a delivery log you can read and replay from the console or the API.

## Registering an endpoint

In the console, open **Developers** and add an endpoint under **Webhooks**. With an API key that holds `webhooks:manage`:

```sh
curl -X POST https://ujira.co/v1/webhook-endpoints \
  -H "Authorization: Bearer $UJIRA_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/ujira/webhooks","eventTypes":["payout.paid","payout.failed"]}'
```

The answer holds the endpoint and its signing secret, `whsec_...`. The secret is shown once, in that answer, and never again: store it with your other secrets. If you lose it, rotate it.

The URL must be https on a public host. URLs with a user name or password, plain IP addresses on private, loopback or link local ranges, and names such as `localhost` are refused. The host is resolved again before every delivery, and a delivery to a name that now points at a private address is refused and recorded as a failed attempt. Redirects are never followed: a 3xx answer counts as a failed attempt.

A project has at most 10 endpoints.

## Events

| Type                                                                                                                                                                                                                                           | When                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `payout.queued`, `payout.submitting`, `payout.pending_approval`, `payout.approved`, `payout.settling`, `payout.paid`, `payout.partly_paid`, `payout.needs_attention`, `payout.blocked`, `payout.rejected`, `payout.cancelled`, `payout.failed` | A payout reached that status                              |
| `mandate.created`                                                                                                                                                                                                                              | A mandate was made or attached to the project             |
| `mandate.funded`, `mandate.withdrawn`, `mandate.recipients_allowed`, `mandate.paused`, `mandate.resumed`, `mandate.revoked`                                                                                                                    | The owner's transaction for that action landed            |
| `webhook.test`                                                                                                                                                                                                                                 | You pressed **Send test event** or called `POST .../test` |

The body is JSON:

```json
{
  "id": "6f1c2b0e-3a4d-4c1e-9d55-2f0b8f2f7a10",
  "type": "payout.paid",
  "createdAt": "2026-12-04T10:00:00.000Z",
  "projectId": "...",
  "data": {
    "payoutId": "...",
    "mandateId": "...",
    "recipientId": "...",
    "status": "paid",
    "previousStatus": "settling",
    "amount": { "amount": "25000000", "asset": "USDC", "scale": 7, "network": "stellar:testnet" },
    "blockedBy": null,
    "requestTxHash": "..."
  }
}
```

Amounts are integer minor units as a string, with the asset and its scale: `25000000` at scale 7 is 2.5 USDC. Events carry ids and amounts only, never names, emails or your payout metadata.

## Headers

| Header                   | Value                                                    |
| ------------------------ | -------------------------------------------------------- |
| `UJIRA-Event-Id`         | The event id. The same on every attempt and every replay |
| `UJIRA-Event-Type`       | The event type                                           |
| `UJIRA-Timestamp`        | Unix seconds when this attempt was signed                |
| `UJIRA-Signature`        | `t=<unix seconds>,v1=<hex signature>`                    |
| `UJIRA-Delivery-Attempt` | 1 for the first attempt, counting up across replays      |

## Verifying a signature

The signature is the hex HMAC-SHA256, keyed with your whole signing secret (including `whsec_`), of the timestamp, a dot, and the raw request body exactly as received:

```
v1 = hex(HMAC_SHA256(secret, t + "." + raw_body))
```

To verify:

1. Read the raw body before any JSON parsing. Parsing and serialising again changes the bytes.
2. Split `UJIRA-Signature` on commas. Take `t` and every `v1`. Ignore any other key: a later version may add one.
3. Refuse the request if `t` is more than 5 minutes from your clock. This is what stops someone who captured a delivery from sending it again later.
4. Compute the signature above and compare it with each `v1` in constant time. Accept if any matches.
5. Answer 2xx quickly, then do the work. A delivery that takes longer than 10 seconds to answer counts as failed.
6. Keep the event ids you handled and drop a repeat. A retry or a replay carries the same id.

In Node, the package exports the same check:

```ts
import { verifyWebhookSignature } from '@ujira/mcp';

const result = verifyWebhookSignature({
  header: request.headers['ujira-signature'],
  body: rawBody, // a Buffer or string, exactly as received
  secret: process.env.UJIRA_WEBHOOK_SECRET,
});
if (!result.ok) return response.status(400).end();
```

Without it, in a few lines:

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(header: string, rawBody: Buffer, secret: string): boolean {
  const parts = header.split(',').map((part) => part.split('='));
  const t = parts.find(([key]) => key === 't')?.[1];
  const signatures = parts.filter(([key]) => key === 'v1').map(([, value]) => value ?? '');
  if (t === undefined || Math.abs(Date.now() / 1000 - Number.parseInt(t, 10)) > 300) return false;
  const expected = createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest();
  return signatures.some((signature) => {
    const given = Buffer.from(signature, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
```

In Python:

```python
import hashlib, hmac, time

def verify(header: str, raw_body: bytes, secret: str) -> bool:
    parts = [p.split("=", 1) for p in header.split(",")]
    t = next((v for k, v in parts if k == "t"), None)
    if t is None or abs(time.time() - int(t)) > 300:
        return False
    expected = hmac.new(secret.encode(), f"{t}.".encode() + raw_body, hashlib.sha256).hexdigest()
    return any(hmac.compare_digest(expected, v) for k, v in parts if k == "v1")
```

## Rotating the secret

Rotate from the console or with `POST /v1/webhook-endpoints/{id}/rotate-secret`. The answer holds the new secret, once. For 24 hours after a rotation every delivery carries two `v1` values, one for each secret, so you can deploy the new secret without dropping a delivery. After that only the new secret signs.

## Retries, the delivery log and replay

A delivery is tried again after any answer that is not a 2xx, and after a timeout or a refused connection, with a growing wait between attempts: seconds at first, then minutes, then hours, for 12 attempts over about 16 hours. The last failure marks the delivery as a dead letter. Deliveries to one endpoint go out one at a time, so a slow receiver delays only its own events.

New events go out within about a minute of the change. Disabling an endpoint stops its deliveries, and events that happen while it is disabled are not kept for it. Deleting an endpoint calls off whatever was still waiting.

The delivery log lists every delivery with its status, attempt count and last response code; each delivery shows every attempt with its response code and how long it took. Your server's response body is never stored.

Replay a delivery that succeeded, ran out of attempts or was called off from the log, or with `POST /v1/webhook-endpoints/{id}/deliveries/{deliveryId}/replay`. It is sent again under the same event id, with a fresh timestamp and signature.
