# UAT provider emulators and UAT TLS

UAT only. Production behaviour is unchanged.

Owner decision (`OWNER_DELEGATED_DECISIONS_2026-11-26.md`, section added 2026-11-30): real Razorpay, MSG91, Amazon SES and Firebase sandbox accounts need sign-up, KYC and identity steps that cannot be automated. UAT therefore runs local emulators that follow each provider's documented protocol, driven by generated UAT-only test secrets. A check that passes against them is recorded as **MET (emulated)**. That is not certification against the real provider: running the same checks with real sandbox keys stays an owner action before production.

## Provider emulators

Code: `infrastructure/uat-ec2/emulators/provider-emulator.mjs` (Node, no dependencies; one container per provider, `PROVIDER=razorpay|msg91|ses|fcm`). Overlay: `infrastructure/uat-ec2/docker-compose.uatenv-emulators.yml`.

| Emulator            | What it implements                                                                                                                                                                                                                                                                                                                                                                                                                 | What it does not do                                            |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `razorpay-emulator` | HTTP Basic key id/secret; `POST /v1/orders`, `GET /v1/orders/:id`, `POST /v1/payments/:id/refund` (capped at the unrefunded amount). Test checkout `POST /_emulator/checkout/:orderId/pay` captures a payment, returns the checkout signature and posts `payment.captured` (or `payment.failed`) to the gateway, signed with hex HMAC-SHA256 of the raw body and `RAZORPAY_WEBHOOK_SECRET`. Redelivery resends the identical body. | No checkout.js UI, no card/UPI network, no settlement, no KYC. |
| `msg91-emulator`    | `authkey` header; Flow API `POST /api/v5/flow/` (template id, 10-15 digit mobiles); SendOTP send, retry and verify.                                                                                                                                                                                                                                                                                                                | No delivery to a phone, no DLT template approval.              |
| `ses-emulator`      | SES v2 `POST /v2/email/outbound-emails` with full SigV4 verification (key id, region and service scope, 15-minute clock skew, recomputed signature), verified sender, email destinations only.                                                                                                                                                                                                                                     | No mail delivery, no bounces or complaints, no sending quotas. |
| `fcm-emulator`      | OAuth2 `jwt-bearer` token exchange (RS256 assertion verified with the public half of the generated service-account key; issuer, audience, scope and lifetime checked) and HTTP v1 `messages:send` (issued bearer, project id; tokens starting `invalid-` return `UNREGISTERED`).                                                                                                                                                   | No device delivery, no APNs, no topics.                        |
| `mailpit`           | SMTP sink for Keycloak reset-credentials mail (SMTP stays on the compose network).                                                                                                                                                                                                                                                                                                                                                 | No outbound mail.                                              |

Every accepted request is captured in memory. Capture and control endpoints (`/_emulator/*`, except `/_emulator/health`) need `Authorization: Bearer $EMULATOR_CAPTURE_TOKEN`, because captures hold OTP codes and reset links. Mailpit's API needs `MAILPIT_UI_AUTH` basic auth. Only the capture APIs are published, on loopback: razorpay 29050, msg91 29051, ses 29052, fcm 29053, mailpit 29054.

### How the app reaches them

- Endpoint overrides `RAZORPAY_API_BASE_URL`, `MSG91_API_BASE_URL`, `SES_API_BASE_URL`, `FCM_API_BASE_URL` and `FCM_TOKEN_URL` go through `resolveProviderApiBaseUrl` (`@proctira/common`). Unset keeps the real provider endpoint. A set override on a production-like `NODE_ENV` makes the gateway refuse to boot unless `ALLOW_PROVIDER_EMULATORS=1`. The UAT gateway runs `NODE_ENV=production`, so the UAT overlay sets that flag; no production manifest does (contract test `uatenv-emulators.test.mjs`).
- Signature checks are unchanged: the emulator signs with the configured secret, exactly as the provider does, and the gateway verifies the raw body.
- Per-domain modes `PROVIDER_MODE_FEES=live` and `PROVIDER_MODE_NOTIFICATION=live` switch only fees and notification delivery to the live adapters. `PROVIDER_MODE` stays `sandbox`, so WhatsApp and communication delivery do not change.
- With fees live and full Razorpay config, the gateway mounts `POST /api/v1/fees/webhooks/razorpay` (anonymous; the signature is the credential) and `/api/v1/providers/capabilities` reports PSP `liveReady: true`. The capability notes name each overridden endpoint variable as "UAT emulator; not certified against the real provider".
- Guardians start an online payment with `POST /api/v1/parent-portal/fees/invoices/:id/online-payment`; the signed webhook settles the invoice and issues the receipt. Staff cash payments are recorded as offline tenders and never reach the PSP. A refund of a Razorpay-settled payment is sent to the provider inside the invoice lock before the ledger row; a provider refusal writes nothing.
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

`uatenv_compose` adds the emulator overlay only when `UATENV_EMULATORS=1` (shell first, then `secrets/uatenv.env`, same rule as `UATENV_PUBLIC_TLS`). The rendered realm gets `resetPasswordAllowed` and, when `UATENV_SMTP_HOST` is set, an `smtpServer` pointing at Mailpit; `uatenv-keycloak.sh` applies both.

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

Set `UATENV_EMULATORS=0` in `secrets/uatenv.env` and redeploy the same (or the previous) commit. The generated keys are inert without the overlay. With the overlay off, the gateway no longer receives the live-mode, Razorpay, MSG91, SES or FCM names, so fees and notifications return to sandbox and the webhook route is not mounted.

## Known gaps (not fixed by PR A)

- **X2.** There is no phone directory for users or guardians, so live SMS fails closed. SMS OTP is unreachable over HTTP: the gateway wires neither `resolvePhone` nor `mfaPolicy`, and OTP SMS uses Twilio or the console provider, not MSG91. Absence alerts publish `AbsenceThresholdExceeded` only with an injected event publisher, nothing consumes it, and recipients are chosen by role. These are product and security decisions. The MSG91 emulator and its interop test ship, so X2 turns MET once a phone source exists.
- **X4.** Guardians, students, teachers, bursars and office staff get 403 on `POST /api/v1/notifications/devices`: the gateway requires `notification:create`, which those roles lack. X4 then registers the device as `uat-principal` and reports the gap.
- **Password reset in the web app.** The web `/forgot-password` page forwards to `${AUTH_SERVICE_URL}/auth/forgot-password`, which no gateway package implements; X3 uses Keycloak's reset-credentials flow. Invites are never emailed (`InviteService` has no email sender).
- **Real Razorpay checkout.** The emulator copies order notes into the payment. With the real checkout, payment notes must carry `tenantId`/`invoiceId`, or the webhook must resolve the invoice by `order_id`.
- **Refund reconciliation.** The provider refund happens inside the invoice lock before the ledger commit. If the commit fails after the provider accepted, reconcile by the refund notes (`invoiceId`, `refundRowId`).
- Replacing the emulators with real sandbox keys is an owner action.
