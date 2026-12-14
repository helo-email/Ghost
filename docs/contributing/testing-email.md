# Receiving and Testing Emails

## Use Mailpit by default

The normal development environment starts Mailpit with Ghost. Run:

```bash
pnpm dev
```

Transactional emails sent by the development site are captured at
[http://localhost:8025](http://localhost:8025) rather than delivered. The
development environment connects Ghost to Mailpit automatically.

Use Mailpit for ordinary local work. It is quick, keeps test messages on your
machine, and does not require provider credentials. It does not exercise the
Mailgun API used for newsletters and other bulk email. If Mailgun credentials
are set, Ghost uses Mailgun instead; see [Test with Mailgun](#test-with-mailgun).

## Capture bulk email in Mailpit

To capture newsletters and other bulk email locally, run:

```bash
pnpm dev:fake-mailgun
```

This starts the full development environment, including the Admin and Portal
watchers, plus the E2E fake Mailgun server running in Docker. Ghost sends bulk email to the fake
Mailgun API, which personalizes each recipient's message and forwards it to
[Mailpit](http://localhost:8025). Transactional email continues to use Mailpit
over SMTP. No Mailgun credentials or local configuration files are needed.

The fake server also simulates what recipients do, so newsletter analytics
fill in. Each recipient gets a `delivered` event, and some open the email
within five minutes and click its tracked links. Ghost picks the events up when
its email analytics job next polls the fake events API. Change the behaviour
while it runs, for example to bounce 5% of recipients or make the API slow:

```bash
curl -X PATCH http://127.0.0.1:4010/__fake/config \
  -H 'Content-Type: application/json' \
  -d '{"failedRate": 0.05, "minResponseDelayMs": 200, "maxResponseDelayMs": 2000}'
```

`GET /__fake/config` lists every setting, and `POST /__fake/reset` clears
stored messages, events and pending clicks. Settings return to the
`FAKE_MAILGUN_*` values in
[`compose.dev.fake-mailgun.yaml`](../../compose.dev.fake-mailgun.yaml) when the
container restarts. Failed events disable email for those members, as a real
bounce would.

The fake server listens on `127.0.0.1:4010`, and Ghost starts once Mailpit and
fake Mailgun are healthy. Press `Ctrl+C` to stop Ghost; fake Mailgun keeps
running with the other Docker services until `pnpm dev:down --all`. Run one
development variant at a time.

## Send bulk email through a fake Helo

To send newsletters and other bulk email through Ghost's Helo provider without
a Helo account, run:

```bash
pnpm dev:fake-helo
```

This is the same development environment as `pnpm dev:fake-mailgun`, with the
E2E fake Helo server in place of fake Mailgun. The overlay sets
`bulkEmail.provider` to `helo` and turns on the `heloEmailProvider` labs flag,
so Ghost sends bulk email to the fake Helo API. The fake renders each message
with Helo's `simple` templating and forwards it to
[Mailpit](http://localhost:8025). Transactional email continues to use Mailpit
over SMTP.

The fake behaves like a channel whose unsubscribe mode is `delegated`. It
refuses a marketing message that doesn't have exactly one recipient and one
`List-Unsubscribe` URL. It also rewrites that header to its own proxy, which
forwards a one-click unsubscribe to Ghost. Unlike Helo, it accepts an `http`
unsubscribe URL, since development sites have no TLS. Each recipient gets a
`delivered` event, and some open the email within five minutes. Change the
behaviour while it runs. For example, bounce 5% of recipients, or fail 10% of
the messages in each broadcast so Ghost has failures to reconcile:

```bash
curl -X PATCH http://127.0.0.1:4011/__fake/config \
  -H 'Content-Type: application/json' \
  -d '{"bouncedRate": 0.05, "messageFailureRate": 0.1}'
```

To make Helo hold an address, run:

```bash
curl -X POST http://127.0.0.1:4011/__fake/suppressions \
  -H 'Content-Type: application/json' \
  -d '{"email": "member@example.com", "reason": "complaint"}'
```

`GET /__fake/config` lists every setting, and `POST /__fake/reset` clears
stored messages, events, broadcasts and suppressions. Settings return to the
`FAKE_HELO_*` values in
[`compose.dev.fake-helo.yaml`](../../compose.dev.fake-helo.yaml) when the
container restarts. The fake server listens on `127.0.0.1:4011`, and runs until
`pnpm dev:down --all`, like fake Mailgun. Run one development variant at a
time.

## Test with Mailgun

Use Mailgun when the provider interaction is part of the behaviour you need to
test. Add a test Mailgun domain and API key to `.env` (copy
[`.env.example`](../../.env.example)), or export them in your shell:

```bash
export MAILGUN_API_KEY=...
export MAILGUN_DOMAIN=sandbox123.mailgun.org
```

With both set, `pnpm dev`, `pnpm dev:up` and the other host development
variants send transactional, newsletter, and automation email through the
Mailgun API instead of Mailpit. On startup they print
`Email: all email is sent through Mailgun`; `pnpm dev:up` writes it to the log
file it names. Without credentials, those variants capture transactional email
in Mailpit and cannot send newsletters, as described above.
`pnpm dev:fake-mailgun` keeps using the fake Mailgun server even when
credentials are set. To use Mailpit for one run while credentials are set,
clear the key:

```bash
MAILGUN_API_KEY= pnpm dev
```

The example `.env` also documents the optional sender (`MAILGUN_FROM`) and the
API URLs EU domains need: set both `MAILGUN_API_URL`, used for transactional
email, and `MAILGUN_BASE_URL`, used for bulk email. Never commit `.env` or
provider credentials.

The development environment supplies Ghost's Mailgun configuration for you. Do
not add SMTP credentials or Mailgun settings to `config.local.json`. The
development command chooses Mailgun or Mailpit when it starts, and Ghost's
automatic reloads keep that choice. After setting or clearing the credentials,
stop and rerun `pnpm dev`, or run `pnpm dev:down` and then `pnpm dev:up`.

If you use a Mailgun sandbox domain, add and verify each intended recipient in
Mailgun before testing delivery.

This sends real email through an external service. Use test addresses and the
smallest useful recipient list. Remove the credentials when provider behaviour
is not under test.

## Automated tests

Automated tests must not call the real Mailgun or Helo API. Ghost has to send
correctly through every provider, so a browser E2E test whose subject is
sending, not one provider, enables bulk email without naming a provider:

```ts
test.use({bulkEmailEnabled: true});
```

That starts the fake Mailgun service, or the fake Helo service when
`GHOST_E2E_EMAIL_PROVIDER=helo`. The `bulkEmail` fixture lists the addresses
the provider was asked to send to, whichever it is, and both fakes forward
messages to Mailpit, so `emailClient` works for either. CI's email leg runs
these tests once against each provider. A test that sets `bulkEmailEnabled`
must be in that leg's `EMAIL_PROVIDER_TEST_FILES` list in
`.github/workflows/e2e-tests.yml`;
[a fixtures test](../../e2e/tests/fake-services/bulk-email-leg.test.ts) fails
when the two differ. To run them against Helo locally:

```bash
GHOST_E2E_EMAIL_PROVIDER=helo pnpm --filter @tryghost/e2e test tests/admin/posts/publishing.test.ts
```

A test of one provider's own behaviour enables that provider's fake directly:

```ts
test.use({mailgunEnabled: true});
```

The fake service records Mailgun requests and forwards rendered messages to
Mailpit, where tests can inspect them with the existing email fixture. It
records a `delivered` event per recipient and simulates nothing else unless a
test asks: `mailgun.configure()` turns on opens, clicks, bounces or failures,
and `mailgun.addEvent()` records a specific event such as a complaint. See the
[E2E workspace README](../../e2e/README.md) and the
[publishing test](../../e2e/tests/admin/posts/publishing.test.ts) for
the current fixtures and an example.

To test the fake Helo service directly, use:

```ts
test.use({heloEnabled: true});
```

It records each message as its recipient gets it, with Helo's `simple`
templating applied and `List-Unsubscribe` pointing at its unsubscribe proxy.
`helo.getUnsubscribes()` lists the one-click unsubscribes the proxy forwarded
to Ghost. As with Mailgun, it records only `delivered` events unless
`helo.configure()` or `helo.addEvent()` asks for more, and `helo.suppress()`
makes Helo hold an address.

Ghost Core tests use fakes instead of provider credentials. Start with the
[testing guide](testing.md) to choose the suite closest to the behaviour being
changed.

- `ghost/test/utils/email-provider-contract/` holds the provider contract
  suite and a nock fake of each provider's API, `fakeMailgunApi()` and
  `fakeHeloApi()`. A provider's unit tests run the contract suite against the
  provider and its fake.
- `ghost/test/e2e-api/email-providers/provider-journeys.test.ts` runs Ghost's
  email journeys once per provider: a newsletter, an automation email and a
  gift email are sent through the booted Ghost to the fake, and the fake's
  events are read back into analytics. Add a journey there when a change
  affects how Ghost sends or reads events through any provider. It runs in
  CI's Core acceptance tests.
- Older Core tests stub `MailgunClient` directly. They cover Mailgun only.
