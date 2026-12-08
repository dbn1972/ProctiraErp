# UAT provider emulators and UAT TLS

UAT only. Production behaviour is unchanged.

Owner decision (`OWNER_DELEGATED_DECISIONS_2026-11-26.md`, section added 2026-11-30): real Razorpay, MSG91, Amazon SES and Firebase sandbox accounts need sign-up, KYC and identity steps that cannot be automated. UAT therefore runs local emulators that follow each provider's documented protocol, driven by generated UAT-only test secrets. A check that passes against them is recorded as **MET (emulated)**. That is not certification against the real provider: running the same checks with real sandbox keys stays an owner action before production.

## Provider emulators

Code: `infrastructure/uat-ec2/emulators/provider-emulator.mjs` (Node, no dependencies; one container per provider, `PROVIDER=razorpay|msg91|ses|fcm`). Overlay: `infrastructure/uat-ec2/docker-compose.uatenv-emulators.yml`.

| Emulator            | What it implements                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | What it does not do                                            |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `razorpay-emulator` | HTTP Basic key id/secret; `POST /v1/orders`, `GET /v1/orders/:id`, `POST /v1/payments/:id/refund` (capped at the unrefunded amount; `X-Refund-Idempotency` returns the first refund for a repeated request). Test checkout `POST /_emulator/checkout/:orderId/pay` captures a payment, returns the checkout signature and posts `payment.captured` (or `payment.failed`) to the gateway, signed with hex HMAC-SHA256 of the raw body and `RAZORPAY_WEBHOOK_SECRET`. As with the real checkout, payment notes are only the notes the checkout passed; order notes are not copied. Redelivery resends the identical body. | No checkout.js UI, no card/UPI network, no settlement, no KYC. |
| `msg91-emulator`    | `authkey` header; Flow API `POST /api/v5/flow/` (template id, 10-15 digit mobiles); SendOTP send, retry and verify.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | No delivery to a phone, no DLT template approval.              |
| `ses-emulator`      | SES v2 `POST /v2/email/outbound-emails` with full SigV4 verification (key id, region and service scope, 15-minute clock skew, recomputed signature), verified sender, email destinations only.                                                                                                                                                                                                                                                                                                                                                                                                                          | No mail delivery, no bounces or complaints, no sending quotas. |
| `fcm-emulator`      | OAuth2 `jwt-bearer` token exchange (RS256 assertion verified with the public half of the generated service-account key; issuer, audience, scope and lifetime checked) and HTTP v1 `messages:send` (issued bearer, project id; tokens starting `invalid-` return `UNREGISTERED`).                                                                                                                                                                                                                                                                                                                                        | No device delivery, no APNs, no topics.                        |
| `mailpit`           | SMTP sink for Keycloak reset-credentials mail (SMTP stays on the compose network).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | No outbound mail.                                              |

Every accepted request is captured in memory. Capture and control endpoints (`/_emulator/*`, except `/_emulator/health`) need `Authorization: Bearer $EMULATOR_CAPTURE_TOKEN`, because captures hold OTP codes and reset links. Mailpit's API needs `MAILPIT_UI_AUTH` basic auth. Each emulator's whole port (provider API and capture API) is published on loopback only: razorpay 29050, msg91 29051, ses 29052, fcm 29053, mailpit 29054 (API/UI; SMTP is not published). Provider endpoints still need the provider credentials. Inside the container the emulators listen on `HOST=0.0.0.0` (compose network); run on a host without `HOST`, an emulator binds 127.0.0.1.

### How the app reaches them

- Endpoint overrides `RAZORPAY_API_BASE_URL`, `MSG91_API_BASE_URL`, `SES_API_BASE_URL`, `FCM_API_BASE_URL` and `FCM_TOKEN_URL` go through `resolveProviderApiBaseUrl` (`@proctira/common`). Unset keeps the real provider endpoint. A set override on a production-like `NODE_ENV` makes the gateway refuse to boot unless `ALLOW_PROVIDER_EMULATORS=1`. The UAT gateway runs `NODE_ENV=production`, so the UAT overlay sets that flag; no production manifest does (contract test `uatenv-emulators.test.mjs`).
- Signature checks are unchanged: the emulator signs with the configured secret, exactly as the provider does, and the gateway verifies the raw body.
- Per-domain modes `PROVIDER_MODE_FEES=live` and `PROVIDER_MODE_NOTIFICATION=live` switch only fees and notification delivery to the live adapters. `PROVIDER_MODE` stays `sandbox`, so WhatsApp and communication delivery do not change.
- With fees live and full Razorpay config, the gateway mounts `POST /api/v1/fees/webhooks/razorpay` (anonymous; the signature is the credential) and `/api/v1/providers/capabilities` reports PSP `liveReady: true`. The capability notes name each overridden endpoint variable as "UAT emulator; not certified against the real provider".
- Guardians start an online payment with `POST /api/v1/parent-portal/fees/invoices/:id/online-payment`; the signed webhook settles the invoice and issues the receipt. The webhook reads the tenant, invoice and payer from the server-created order (`GET /v1/orders/:order_id`), never from the payment notes, which the client sets at checkout. An unknown order or an unreachable provider is not settled: the lookup failure is a 5xx, so Razorpay redelivers.
- A verified capture the ledger cannot apply (a second order for an already paid invoice, an amount above the balance, a void invoice, no order or an order without a binding) is answered 200 `{ settled: false, reason: "unapplied_capture" }` and recorded: an error log naming the provider payment, order, amount and reason, plus an audit row (`entityType: fees`, `metadata.regulated: fees.payment.psp.unapplied`) under the order's tenant. If that audit row cannot be written the route answers 503, so Razorpay retries. Without a trusted tenant (no order binding) the error log is the only record. The money stays captured at Razorpay; finance refunds or reconciles it.
- Staff cash payments are recorded as offline tenders and never reach the PSP. A refund of a Razorpay-settled payment is sent to the provider inside the invoice lock before the ledger row, with a 10-second request timeout and an `X-Refund-Idempotency` key derived from the payment's ledger state; a provider refusal or timeout writes nothing.
- Live email and SMS address the recipient through a contact resolver, never the user id. Email comes from the Keycloak identity projection; there is no phone source, so live SMS fails closed with "No phone number on file".

### Env names (values live only in `secrets/uatenv.env`)

`UATENV_EMULATORS`, `UATENV_EMULATOR_IMAGE`, `UATENV_MAILPIT_IMAGE`, `EMULATOR_CAPTURE_TOKEN`, `MAILPIT_UI_AUTH`, `PROVIDER_MODE_FEES`, `PROVIDER_MODE_NOTIFICATION`, `ALLOW_PROVIDER_EMULATORS`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `RAZORPAY_EMULATOR_WEBHOOK_URL`, `RAZORPAY_API_BASE_URL`, `MSG91_AUTH_KEY`, `MSG91_TEMPLATE_ID`, `MSG91_API_BASE_URL`, `SES_REGION`, `SES_FROM_ADDRESS`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `SES_API_BASE_URL`, `FCM_PROJECT_ID`, `FCM_CLIENT_EMAIL`, `FCM_PRIVATE_KEY`, `FCM_EMULATOR_PUBLIC_KEY`, `FCM_API_BASE_URL`, `FCM_TOKEN_URL`, `UATENV_SMTP_HOST`, `UATENV_SMTP_PORT`, `UATENV_SMTP_FROM`.

The gateway's object storage clients use `S3_ACCESS_KEY` / `S3_SECRET_KEY` explicitly, so the SES emulator's `AWS_*` credentials do not reach MinIO.

### Generator and overlay switch

```bash
# Adds the names above to secrets/uatenv.env (mode 600). Idempotent: existing values are
# never replaced; a second run changes nothing. Prints names only.
bash tools/scripts/uatenv/uatenv-emulator-secrets.sh
bash tools/scripts/uatenv/uatenv-emulator-secrets.sh --names
bash tools/scripts/uatenv/uatenv-emulator-secrets.sh --check   # presence + mode 600
```

`uatenv_compose` adds the emulator overlay only when `UATENV_EMULATORS=1` (shell first, then `secrets/uatenv.env`, same rule as `UATENV_PUBLIC_TLS`). With `UATENV_EMULATORS=1` and `UATENV_SMTP_HOST` set, the rendered realm gets `resetPasswordAllowed: true` and an `smtpServer` pointing at Mailpit. Otherwise it gets `resetPasswordAllowed: false` and an explicit empty `smtpServer`, so the rollback clears a previously applied Mailpit host. `uatenv-keycloak.sh` applies both keys.

## Running X1-X4

```bash
node tools/scripts/uatenv/uatenv-x-providers.mjs all --target uat --out <E3 evidence dir>/x1-x4
```

Credentials are read in-process from `secrets/uat-users.tsv` and `secrets/uatenv.env`. Results (`x-results.json`, `x-results.md`) hold ids and statuses only.

| Item | Check                                                                                                                                                                                                           | MET (emulated) when                                         |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| X1   | Bursar invoice; parent online-payment order; emulator checkout; signed webhook; invoice paid and receipt; redelivery stays one payment; tampered signature 401; bursar refund at the provider and in the ledger | every step holds                                            |
| X2   | SMS notification to `uat-parent` through MSG91                                                                                                                                                                  | the MSG91 emulator captured it (FAIL today, see known gaps) |
| X3   | Keycloak forgot-password for `uat-parent`; mail in Mailpit; the action-token link opens the update-password form (the password is not changed). X3b: app email to `uat-bursar` through SES                      | the reset link works (X3b reported alongside)               |
| X4   | Device registration, push notification, FCM capture for that token, device cleanup                                                                                                                              | FCM captured the message after an RS256 token exchange      |

### Order after PR A merges (Track 5)

1. `UATENV_HOME=<UAT home> bash tools/scripts/uatenv/uatenv-emulator-secrets.sh`, then `--check`.
2. `bash tools/scripts/uatenv/uatenv-redeploy.sh <merged sha> --tooling-ref <merged sha>`.
3. `bash tools/scripts/uatenv/uatenv-keycloak.sh`, then `bash tools/scripts/uatenv/uatenv-health.sh`.
4. `node tools/scripts/uatenv/uatenv-x-providers.mjs all --target uat --out <E3 evidence dir>/x1-x4`.

### Rollback

Set `UATENV_EMULATORS=0` in `secrets/uatenv.env` and redeploy the same (or the previous) commit, then run `uatenv-keycloak.sh`. The generated keys are inert without the overlay. With the overlay off, the gateway no longer receives the live-mode, Razorpay, MSG91, SES or FCM names, so fees and notifications return to sandbox and the webhook route is not mounted. The re-rendered realm turns "Forgot password" off and sends an empty `smtpServer`, which removes the Mailpit host from Keycloak.

## Known gaps (not fixed by PR A)

- **X2.** There is no phone directory for users or guardians, so live SMS fails closed. SMS OTP is unreachable over HTTP: the gateway wires neither `resolvePhone` nor `mfaPolicy`, and OTP SMS uses Twilio or the console provider, not MSG91. Absence alerts publish `AbsenceThresholdExceeded` only with an injected event publisher, nothing consumes it, and recipients are chosen by role. These are product and security decisions. The MSG91 emulator and its interop test ship, so X2 turns MET once a phone source exists.
- **X4.** Guardians, students, teachers, bursars and office staff get 403 on `POST /api/v1/notifications/devices`: the gateway requires `notification:create`, which those roles lack. X4 then registers the device as `uat-principal` and reports the gap.
- **Password reset in the web app.** The web `/forgot-password` page forwards to `${AUTH_SERVICE_URL}/auth/forgot-password`, which no gateway package implements; X3 uses Keycloak's reset-credentials flow. Invites are never emailed (`InviteService` has no email sender).
- **Duplicate online orders.** `createOnlinePaymentOrder` opens a new Razorpay order on every call, so two tabs or two guardians can each pay the full balance. The second capture is acknowledged as an unapplied capture and audited (see above), not applied; the payer must be refunded by finance. Reusing or refusing an open order needs stored order state (a schema change) and is not part of PR A.
- **Refund reconciliation.** The provider refund happens inside the invoice lock before the ledger commit. A retry of the same refund after a lost response or failed commit sends the same `X-Refund-Idempotency` key and identical body, so Razorpay returns the first refund. A retry with a different amount is a new refund. If the commit fails after the provider accepted, reconcile by the refund notes (`invoiceId`, `refundRowId`); the row id is derived from the same key, so a successful retry posts under that id.
- Replacing the emulators with real sandbox keys is an owner action.
- **t09 docs-hidden oracle (follow-up for the t09 owner, SR-A7).** The production gateway answers an anonymous `GET /docs` or `/docs/json` with 401, because its auth hook answers anonymous requests for unregistered paths; an authenticated request gets 404 (not registered in production). `tools/aitest/src/tracks/t09-security-probing` case `sec:hdr:docs-hidden-in-production` accepts only 404/403, so a production-mode t09 run would file a false exposure finding. `uatenv-tls-check.mjs` already treats 401 plus an authenticated 404 with no OpenAPI body as hidden. PR A does not edit the t09 suite; its owner should accept 401 when the body is not an OpenAPI document, or add the authenticated probe.

## UAT TLS (loopback HTTPS on the proxy)

Owner decision (same section, 2026-11-30): a local UAT CA and HTTPS on the UAT proxy, loopback only. This is not public exposure (see X5 below).

- **CA.** The UAT-internal CA `CN=proctira-uatenv internal CA` that already signs the MinIO certificate: key `secrets/tls/ca.key` (mode 600), certificate `runtime/generated/tls/ca.crt` (public). It is trusted only by clients that are given `ca.crt`. Never install it on a production system or use it for a public host.
- **Proxy certificate.** `tools/scripts/uatenv/uatenv-tls-secrets.sh` issues `secrets/tls/proxy.key` (600, never committed) and `runtime/generated/tls/proxy.crt` (644) for `*.<UATENV_TENANT_BASE_DOMAIN>`, `*.<UATENV_PLATFORM_DOMAIN>`, `localhost` and `127.0.0.1` (serverAuth, 397 days, never past the CA). It is idempotent: it reissues only when the certificate is missing, does not chain to the CA, expires within 30 days, has other SANs or does not match the key. It creates the CA when absent. `--check` verifies chain, SANs, expiry, key match and file modes; `--names` lists the managed keys. No key material is printed.
- **Switch.** The script appends `UATENV_UAT_TLS=1` (an existing value, including `0`, is kept) and `UATENV_PROXY_TLS_USER` (the key owner's `uid:gid`). With the flag on, `uatenv-render.mjs` adds `listen 29443 ssl` (TLS 1.2/1.3) to every server block, HTTP 29080 stays, and `uatenv_compose` adds `infrastructure/uat-ec2/docker-compose.uatenv-tls.yml`. That overlay publishes `127.0.0.1:29043 -> 29443`, mounts the certificate and key read-only, and runs nginx as `UATENV_PROXY_TLS_USER`. The image's default uid 101 cannot read a mode-600 key owned by the host user (`nginx: [emerg] cannot load certificate key … Permission denied`), and the key mode is not widened. The container is still read-only. It stays non-root because the script refuses to run as root, refuses a root-owned `proxy.key`, and `--check` refuses a uid-0 `UATENV_PROXY_TLS_USER`; run it as the UAT service user, never with `sudo`. `UATENV_UAT_TLS=1` and `UATENV_PUBLIC_TLS=1` are exclusive; the renderer refuses both.
- **Health.** With the flag on, `uatenv-health.sh` also probes `https://127.0.0.1:29043` (proxy health, `api.` host, tenant `/login`), verified against `ca.crt`.
- **Checker.** `node tools/scripts/uatenv/uatenv-tls-check.mjs --target uat --out <dir>` writes `tls-results.{json,md}`. It checks the handshake to the tenant, `api.` and `auth.` hosts with the UAT CA, and that the handshake is refused without it. It confirms the HTTP listener still serves. Over HTTPS it checks the production headers: HSTS of at least one year, `nosniff`, CSP `frame-ancestors`, `X-Frame-Options`, `Referrer-Policy`, and no `X-Powered-By` on web `/login`, gateway `/health` and the authenticated t09 case `GET /api/v1/notifications/preferences`. It checks that `/docs` and `/docs/json` are hidden, and that the web sign-in as `uat-parent` sets `access_token`/`refresh_token` with `Secure`, `HttpOnly` and `SameSite`. It always writes X5 as EXTERNALLY_BLOCKED. Run it with `NODE_EXTRA_CA_CERTS` unset.
- **Tester laptop.** Tunnel the port and trust the CA in a separate browser profile only: `ssh -L 29043:127.0.0.1:29043 <host>`, import `runtime/generated/tls/ca.crt` as an authority, then open `https://sunrise-public-school.proctira.localhost:29043/login`. `*.localhost` resolves to the loopback address in current browsers. Remove the CA from the profile when UAT ends.

### Order after PR A merges (Track 5, TLS)

1. `UATENV_HOME=<UAT home> bash tools/scripts/uatenv/uatenv-tls-secrets.sh`, then `--check`.
2. The same redeploy as for the emulators (`uatenv-redeploy.sh <merged sha> --tooling-ref <merged sha>`). It renders nginx with the TLS listener and applies the TLS overlay.
3. `bash tools/scripts/uatenv/uatenv-health.sh` (includes the three HTTPS probes).
4. `node tools/scripts/uatenv/uatenv-tls-check.mjs --target uat --out <E3 evidence dir>/tls`.

Rollback: set `UATENV_UAT_TLS=0` in `secrets/uatenv.env` and redeploy. The certificate files are inert without the overlay.

## X5 public exposure (EXTERNALLY_BLOCKED)

X5 stays EXTERNALLY_BLOCKED. This work makes no AWS security-group change, no public DNS change and creates no AWS account. The UAT CA is not a substitute: browsers outside the tunnel do not trust it. Owner steps to expose UAT later:

1. DNS: a wildcard such as `*.uat.<domain>` for tenant hosts, plus `api.`, `auth.` and `register.` under a platform domain (for example `platform.uat.<domain>`), pointing at the instance's public IP or an ALB.
2. Security group: inbound TCP 443 from the allowed tester CIDRs only (TCP 80 only if HTTP-01 validation is used).
3. A publicly trusted certificate for those names (Let's Encrypt DNS-01 for the wildcard, or ACM on an ALB that forwards to the loopback proxy). Do not use the UAT CA.
4. In `secrets/uatenv.env`: `UATENV_UAT_TLS=0`, `UATENV_PUBLIC_TLS=1`, `UATENV_PUBLIC_BIND=<interface>`, `UATENV_TLS_CERT=<fullchain path>`, `UATENV_TLS_KEY=<key path>`, `UATENV_PUBLIC_SCHEME=https`, `UATENV_PUBLIC_PORT=443`, `UATENV_TENANT_BASE_DOMAIN=…`, `UATENV_PLATFORM_DOMAIN=…`.
5. `ensure` does not rewrite existing keys. Delete or edit by hand `KEYCLOAK_ISSUER`, `KEYCLOAK_REDIRECT_URI`, `NEXT_PUBLIC_WEB_URL`, `CORS_ORIGINS`, `GATEWAY_URL` and `NEXT_PUBLIC_API_URL`, then run `uatenv-secrets.sh` to regenerate them for the new names.
6. `uatenv-redeploy.sh <current sha>`, `uatenv-keycloak.sh`, `uatenv-health.sh`. Replace the Keycloak bootstrap admin before opening the port. `uatenv-tls-check.mjs` checks the loopback listener with the UAT CA only. For the public names, repeat its header and cookie checks with `curl -sI https://<host>/…` from outside the instance; the checker has no public-target mode yet. Full details: `UAT_ENVIRONMENT.md`, "Public exposure".
