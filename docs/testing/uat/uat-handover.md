# ProctiraERP UAT handover (28 Dec 2026)

For the owner and the UAT testers. This file names secrets but holds no secret values. It replaces the 26 Dec handover (deployed `1d657e04`). Evidence lives on the UAT host under `/home/ec2-user/ProctiraErp/.agents/tasks/`, not in this repository. Emulated provider results are labelled "MET (emulated)".

| Item                                | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Deployed commit on the UAT stack    | `26d778fc33de6aa3eab875fa96e0f66d6f8ceccd` (PR #905), image tag `uatenv-26d778fc33de`, deployed 2026-12-28T02:58:38Z. Push CI on that sha, all `completed success`: CI 52159052865, E2E Backend Ready 52159052912, Definition of Done 52159052847, Supply Chain 52159052840, Release 52165138526. All 9 app images carry that revision label. No migration in this deploy (Prisma: no pending; db/sql applied 0, 244 in the ledger); `check-force-rls` PASS; `proctira_app` is NOSUPERUSER NOBYPASSRLS |
| Previous commit (kept for rollback) | `1d657e0476d5d3310bb6badbd7e43f03fdd60693` (PR #890). No migration ran in this deploy, so it runs against the same schema (db/sql 244 including 371-378, and Prisma `20261214_prc_l350_numeric_marks`). Backup before the redeploy: `ProctiraErp-uat-environment-ec2/backups/proctira-20261228T023647Z.dump.gpg`                                                                                                                                                                                       |
| `main` when this was written        | `c901d428e` (PR #907, dependency minor/patch batch). It is ahead of the deployed commit by #907, which is not deployed. This handover's PR is not deployed either                                                                                                                                                                                                                                                                                                                                      |
| E3 status on 26d778fc               | Items 1-9 MET; X1, X2, X3, X4 MET (emulated); X5 EXTERNALLY_BLOCKED; UAT TLS PASS 13/13. No item is NOT MET. Real provider keys and the E4 signature are EXTERNALLY_BLOCKED. "MET (emulated)" is not certification against a real provider                                                                                                                                                                                                                                                             |
| E4 status                           | Not signed (EXTERNALLY_BLOCKED). An AI-run rehearsal exists (section 6): 44 / 54 tasks passed. The owner sign-off pack is `docs/testing/uat/E4-signoff-pack.md`                                                                                                                                                                                                                                                                                                                                        |
| Evidence                            | Current, under `ProctiraErp-uat-last-gaps-2026-12-25/`: `deploy/evidence.md`, `e3r4/evidence.md`, `e3r4/new-defects.md`, `e4r4/results.md`. History: `ProctiraErp-uat-final-gaps-2026-12-12/e3r3/`, `e4r3/` (1d657e04); `ProctiraErp-finish-up-2026-11-30/e3r2/`, `e4r2/` (f0afbdaa) and `e3/`, `e4/` (c47e3e10)                                                                                                                                                                                       |

## 1. Fix PRs in the deployed build

Merged in this run (UAT last gaps):

| PR                                           | Merge sha                                  | Scope                                                                                                                                                                |
| -------------------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #904 (`fix/uat-final-closeout`)              | `910bc633ba3d06bbd6490b99b424a088e59335ff` | Nightly runner reads the rate limit from `/health` (E3R3-N1); the 26 Dec sign-off pack and handover                                                                  |
| #906 (`test/uat-payroll-e2e-t12-idempotent`) | `be4279e4512d2a3989c2fe82166da11d931d7c9a` | Payroll e2e specs 93/94 expect payable days per #868 (E3R3-N2); the t12 suite releases the persona student's leftover persona bed before warden:assign-bed (E4R3-N2) |
| #905 (`security/uat-invite-single-use`)      | `26d778fc33de6aa3eab875fa96e0f66d6f8ceccd` | Single-use invite links and no profile form for invitees (E3R3-N3, E3R3-N4); the Users screen's Invite user sends the invite email (E4R3-N1)                         |

Also merged between 1d657e04 and 26d778fc: #901, #902, #903. Earlier fix PRs in the build: #877, #878, #890 (26 Dec handover), #843, #855, #851, #866, #862, #857, #863, #865 (12 Dec handover), and #860, #867, #868, #869, #870, #872, #873, #874, #875, #876, #891, #899.

## 2. URLs and how to reach them

The stack runs on the EC2 build host, compose project `proctira-uatenv`. Every published port listens on `127.0.0.1` only (`ProctiraErp-uat-last-gaps-2026-12-25/e3r4/evidence/uatenv-after.txt`), so you reach it through an SSH tunnel. There is no public access (X5).

### Open the tunnel

```bash
ssh -N -L 29080:127.0.0.1:29080 -L 29043:127.0.0.1:29043 ec2-user@<ec2-public-dns>
```

| Forward                    | For                                                                                                                                |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `-L 29080:127.0.0.1:29080` | HTTP proxy (all apps)                                                                                                              |
| `-L 29043:127.0.0.1:29043` | HTTPS proxy (UAT TLS). Import `runtime/generated/tls/ca.crt` from the UAT home as an authority, in a separate browser profile only |
| `-L 29036:127.0.0.1:29036` | install wizard (not behind the proxy)                                                                                              |
| `-L 29012:127.0.0.1:29012` | RabbitMQ console                                                                                                                   |
| `-L 29016:127.0.0.1:29016` | MinIO console                                                                                                                      |
| `-L 29054:127.0.0.1:29054` | Mailpit (captured reset and invite mails; needs `MAILPIT_UI_AUTH`)                                                                 |

The provider emulators listen on 127.0.0.1:29050 to 29053 (Razorpay, MSG91, SES, FCM). Their capture endpoints need `EMULATOR_CAPTURE_TOKEN`.

Use Chrome or Firefox: they resolve `*.localhost` to your own machine. Safari does not; add these lines to `/etc/hosts` instead:

```text
127.0.0.1 sunrise-public-school.proctira.localhost e2e-tenant-a.proctira.localhost
127.0.0.1 api.proctira-uat.localhost auth.proctira-uat.localhost register.proctira-uat.localhost
127.0.0.1 e2e-registration.proctira.localhost admin.proctira-uat.localhost
127.0.0.1 developers.proctira-uat.localhost www.proctira-uat.localhost
```

### Addresses (after the tunnel is open)

| URL                                                                                        | What it is                                                     |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| `http://sunrise-public-school.proctira.localhost:29080/login` (or `https://…:29043/login`) | School web, tenant A (Sunrise Public School demo). Start here  |
| `http://e2e-tenant-a.proctira.localhost:29080/login`                                       | School web, tenant B (`e2e-tenant-a`), for cross-tenant checks |
| `http://register.proctira-uat.localhost:29080`                                             | Registration (admissions) portal                               |
| `http://e2e-registration.proctira.localhost:29080`                                         | Registration portal for the registration fixture school        |
| `http://admin.proctira-uat.localhost:29080`                                                | Admin console (platform operators)                             |
| `http://developers.proctira-uat.localhost:29080`                                           | Developer portal                                               |
| `http://www.proctira-uat.localhost:29080`                                                  | Public website                                                 |
| `http://127.0.0.1:29036`                                                                   | Install wizard                                                 |
| `http://api.proctira-uat.localhost:29080`                                                  | API gateway (not a tester screen)                              |
| `http://auth.proctira-uat.localhost:29080`                                                 | Keycloak sign-in, reset and invite action pages                |

Any other host name answers `421 Misdirected Request`. Self-service signup (`/signup`) was removed on main and no longer exists.

## 3. Test accounts by role

Passwords are generated on the host and stored only in
`/home/ec2-user/ProctiraErp/.agents/tasks/ProctiraErp-uat-environment-ec2/secrets/uat-users.tsv`
(mode 600). Ask the host operator for a password; do not copy the file off the host. The 28 Dec redeploy re-applied all 31 users (17 role users below and 14 Playwright harness users).

| Username                                  | Role                                 | Use it for                                                                                                                                                                                              | Sign in at    |
| ----------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `uat-platform-admin@proctira-uat.test`    | `super-admin`                        | platform admin inside the school web                                                                                                                                                                    | tenant A      |
| `uat-tenant-admin@proctira-uat.test`      | `admin`                              | school administrator. The Users screen's "Invite user" sends the invite email (E4R3-N1 fixed on UAT, MET (emulated))                                                                                    | tenant A      |
| `uat-principal@proctira-uat.test`         | `principal`                          | dashboards, approvals, reports, substitutions, attendance for any class                                                                                                                                 | tenant A      |
| `uat-teacher@proctira-uat.test`           | `teacher`                            | attendance for its assigned classes 7-A and 9-B at Mayur Vihar (other classes refused by design); timetable with teacher names; it is primary teacher of no section, so gradebook entry is refused (H1) | tenant A      |
| `uat-staff@proctira-uat.test`             | `staff`                              | non-teaching staff                                                                                                                                                                                      | tenant A      |
| `uat-bursar@proctira-uat.test`            | `bursar`                             | fees, counter payments, receipts, refunds                                                                                                                                                               | tenant A      |
| `uat-registrar@proctira-uat.test`         | `registrar`                          | admissions                                                                                                                                                                                              | tenant A      |
| `uat-warden@proctira-uat.test`            | `warden`                             | hostel                                                                                                                                                                                                  | tenant A      |
| `uat-transport-officer@proctira-uat.test` | `transport_officer`                  | transport                                                                                                                                                                                               | tenant A      |
| `uat-nurse@proctira-uat.test`             | `nurse`                              | health. Has a staff row with one ACTIVE assignment at Mayur Vihar (AIT-T12-001 fixed), so health writes work there                                                                                      | tenant A      |
| `uat-health-admin@proctira-uat.test`      | `health_admin`                       | health incidents, vaccinations, PHI access log                                                                                                                                                          | tenant A      |
| `uat-librarian@proctira-uat.test`         | `librarian`                          | library                                                                                                                                                                                                 | tenant A      |
| `uat-parent@proctira-uat.test`            | `guardian`                           | parent portal (one linked Sunrise student; a fictional guardian phone while emulators are on; web forgot-password)                                                                                      | tenant A      |
| `uat-student@proctira-uat.test`           | `student`                            | student portal                                                                                                                                                                                          | tenant A      |
| `uat-b-tenant-admin@proctira-uat.test`    | `admin`                              | tenant B admin, cross-tenant checks                                                                                                                                                                     | tenant B      |
| `uat-b-teacher@proctira-uat.test`         | `teacher`                            | tenant B teacher, not linked to a staff row                                                                                                                                                             | tenant B      |
| `uat-platform-operator@proctira-uat.test` | `platform_admin` (tenant `platform`) | admin console                                                                                                                                                                                           | admin console |

Playwright harness users (not for manual testing) are listed in the same users file.

Other secrets (names only): `secrets/uatenv.env` (Keycloak admin, RabbitMQ, MinIO, datastore passwords, `MINIO_KMS_SECRET_KEY`, emulator settings such as `UATENV_EMULATORS`, `EMULATOR_CAPTURE_TOKEN`, `MAILPIT_UI_AUTH` and generated UAT-only provider test secrets), `secrets/gateway.env` (including `KEYCLOAK_ADMIN_URL`, `KEYCLOAK_ADMIN_CLIENT_ID` and `KEYCLOAK_ADMIN_CLIENT_SECRET` for the `proctira-admin-api` service account, D-UFG-08), `secrets/ops.env` (`MIGRATOR_DATABASE_URL` and others), `secrets/gnupg/`, `secrets/tls/` (UAT-internal CA key `ca.key`).

Test data: the Sunrise demo seed plus UAT-only detail records. The 28 Dec restore drill counted 11 tenants, 19 institutions, 4,099 students and 425 staff across the database (other tasks also write to UAT; the source of the growth since 25 Dec was not established). Everything is fictional. The E3 and E4 runs left test rows behind (attendance, substitutions, a registration application, X1 invoices with receipts `RCP-20261228-000008`/`-000009` and refunds, absence and present marks, notifications, invite rows whose realm users were deleted, persona-tagged records from runs `b173d6`, `a45e2b`/`kefocl` and `ac96ef`/`kmjgop`).

## 4. What to test per module

Use the user manual as the script: `/home/ec2-user/ProctiraErp/.agents/tasks/ProctiraErp-user-manual-2026-11-26/Proctira_User_Manual.docx`. For each module, sign in as the role, do the chapter's "Common tasks", and check that a role outside the module gets "Access denied". Record each failure with the URL, the account, the time and a screenshot.

Notes that changed since 12 Dec:

- **Fees (ch. 12):** staff counter payments (cash, UPI, card) are recorded directly in live mode (D-UFG-01). Parent online payment, the signed webhook, the receipt and a refund work against the **Razorpay emulator only** (X1 MET (emulated)).
- **Attendance and communication (ch. 7, ch. 18):** when a school has set an absence-alert SMS template and a guardian has turned on attendance SMS, marking a student ABSENT for today sends one SMS per day to linked guardians (X2 MET (emulated)). No SMS is sent during the guardian's quiet hours, and a second ABSENT mark for the same student on the same day sends nothing (`already_alerted`); neither is a defect (D-UFG-04/05, N02). SMS goes to the MSG91 emulator and email to the SES emulator or Mailpit. Nothing reaches a real phone or inbox. There is no web screen for the absence-alert setting.
- **Getting started (ch. 1):** Keycloak "Forgot password" and the web `/forgot-password` page both send a reset mail to Mailpit, and the link opens the Keycloak update-password page (MET (emulated)). Invites, from the invite API or from the Users screen's "Invite user", are mailed; the link sets the password and goes straight to "Account updated", and reopening it shows "Action expired" (E3R3-N3, E3R3-N4, E4R3-N1 fixed on UAT, MET (emulated)). If the invite email is not accepted, the user is still added and an amber notice says "the invite email could not be sent"; there is no resend action (D-ULG-01). Invites sent directly through the invite API do not appear on the Users screen.
- **Health (ch. 17):** `uat-nurse` can record allergies, view the health profile and log visits at Mayur Vihar (e4r4 PASS). A nurse needs an ACTIVE staff assignment at the school (onboarding note, D-UFG-E4).
- **Hostel (ch. 15):** the warden can assign a bed to the persona student again on reused UAT data (E4R3-N2 fixed in the t12 suite; e4r4 assign-bed PASS).
- **Timetable (ch. 3):** a teacher sees the timetable grid with teacher names (AIT-T12-008 fixed). In e4r3 the Add meeting form's Staff field said "Staff directory is unavailable" for a teacher (E4R3-O1); not re-checked since.
- **Admissions (ch. 6):** drafting an offer with no seat row says to add seats in the Seat matrix (AIT-T12-009, e4r4 PASS).
- **Staff (ch. 11):** approving a leave with no balance says HR must set the balance first (AIT-T12-010, e4r4 PASS). No web screen sets leave balances. The payroll export's payable days are calendar days paid minus loss-of-pay days (#868; the finance owner still has to confirm this rule).
- **Mobile push (ch. 26):** device registration and push reach the FCM emulator only (X4 MET (emulated)). The mobile app is not deployed on this stack.

## 5. E3 result on 26d778fc (run 2026-12-28)

Source: `ProctiraErp-uat-last-gaps-2026-12-25/e3r4/evidence.md`.

| #   | Item                                                 | Result                 | Key numbers                                                                                                                   |
| --- | ---------------------------------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 1   | Health checks                                        | **MET**                | 45/45 probes, including 3 HTTPS probes. No manual restart                                                                     |
| 2   | All role users: login, home, active and idle refresh | **MET**                | 16 E3 role users pass; matrix byte-identical to e3r3; platform operator console login and refresh PASS; refusals correct      |
| 3   | Render pass (all web routes)                         | **MET**                | 204 PASS / 4 FAIL of 208, the 4 known rows, no regression (`/signup` removed: 209→208)                                        |
| 4   | Secondary-app pass                                   | **MET**                | 33 PASS / 0 FAIL / 1 SKIP                                                                                                     |
| 5   | Cross-tenant, both ways                              | **MET**                | 36/36 PASS                                                                                                                    |
| 6   | Registration journey                                 | **MET**                | 5/5, 1 CI-only skip                                                                                                           |
| 7   | Attendance (teacher) and substitution                | **MET**                | pinned 7-A, 38 rows saved and read back; substitution saved first try; double booking 409                                     |
| 8   | Backup and restore drill                             | **MET**                | restore into a scratch DB, counts PASS                                                                                        |
| 9   | Playwright nightly against UAT                       | **MET**                | documented runner command, rc 0. 475 selected: 473 passed, 0 failed, 0 flaky, 2 skipped; 77/77 specs. `93:331`, `94:460` pass |
| X1  | Online fee payment, webhook, receipt, refund         | **MET (emulated)**     | Razorpay emulator                                                                                                             |
| X2  | Absence-alert SMS (OTP per decision D-UFG-03)        | **MET (emulated)**     | MSG91 emulator captured the alert (run A); run B suppressed as `already_alerted`, not a defect                                |
| X3  | Invite or password-reset email and link              | **MET (emulated)**     | reset, SES email, web forgot-password, invite with reopen refused (400), web Invite user screen 7/7                           |
| X4  | Push to a registered device                          | **MET (emulated)**     | FCM emulator                                                                                                                  |
| X5  | Public exposure                                      | **EXTERNALLY_BLOCKED** | no security group, DNS or public certificate change                                                                           |
| —   | UAT TLS (loopback, UAT CA)                           | **PASS 13/13**         | loopback only; says nothing about X5                                                                                          |
| —   | Real provider keys                                   | **EXTERNALLY_BLOCKED** | emulators only                                                                                                                |
| —   | E4 owner signature                                   | **EXTERNALLY_BLOCKED** | not claimed                                                                                                                   |

Against e3r3 on 1d657e04: item 9 NOT MET → MET (#904, #906) and X3 NOT MET → MET (emulated) (#905); everything else is the same. No allowlist entry was added.

## 6. AI E4 rehearsal on 26d778fc (run 2026-12-28, not owner sign-off)

Source: `ProctiraErp-uat-last-gaps-2026-12-25/e4r4/results.md`. Payment, refund, notification SMS and email results are MET (emulated). The absence-alert SMS was not re-proven in E4R4.

| Role              | Tasks  | Passed (with drift) | Failed | Blocked | Steps passed / steps |
| ----------------- | ------ | ------------------- | ------ | ------- | -------------------- |
| Teacher           | 6      | 4 (2)               | 2      | 0       | 29 / 33              |
| Registrar         | 5      | 4 (1)               | 1      | 0       | 21 / 26              |
| Bursar            | 6      | 6 (2)               | 0      | 0       | 40 / 40              |
| Principal         | 9      | 6 (2)               | 1      | 2       | 56 / 74              |
| Nurse             | 5      | 4 (1)               | 0      | 1       | 23 / 24              |
| Librarian         | 4      | 4 (1)               | 0      | 0       | 18 / 18              |
| Warden            | 5      | 5 (2)               | 0      | 0       | 38 / 38              |
| Parent            | 6      | 5 (0)               | 0      | 1       | 11 / 15              |
| Student           | 5      | 5 (0)               | 0      | 0       | 10 / 10              |
| Platform operator | 3      | 1 (0)               | 2      | 0       | 6 / 13               |
| **Total**         | **54** | **44 (11)**         | **6**  | **4**   | **252 / 291**        |

At 1d657e04 (e4r3): 43 (10) passed, 7 failed, 4 blocked, 252 / 291 steps. Extra journeys: tenant-admin Users-screen invite MET (emulated); parent web forgot-password MET (emulated); X3 API checks including invite reuse refused MET (emulated). The parent absence-alert SMS was not re-proven in this run (same-day `already_alerted`; MET (emulated) in E3r4 run A).

### AIT-T12 findings

| Finding                    | State on UAT 26d778fc                                          |
| -------------------------- | -------------------------------------------------------------- |
| AIT-T12-001                | FIXED (#877): nurse tasks pass                                 |
| AIT-T12-002                | Did not reproduce (platform operator tasks fail on harness H4) |
| AIT-T12-003                | STALE (duplicate of #828 E2E-N4); not reproduced               |
| AIT-T12-008                | FIXED (#878): teacher view-timetable passes                    |
| AIT-T12-009, 010, 011      | FIXED (#878): direct probes pass (010 by screenshot and log)   |
| AIT-T12-004, 005, 006, 007 | Fixed earlier (#828, #865)                                     |

Seed and harness follow-ups without a PR: H1 (teacher section), H2 (sign-out name), H3 (search before picking), H4 (aitest-only tenant). H5 (warden assign-bed on reused data, E4R3-N2) is fixed by #906.

## 7. Open items

No new product, test or environment defect was found in E3r4 or E4R4 (`e3r4/new-defects.md`). E3R3-N1, E3R3-N2, E3R3-N3 (for invites), E3R3-N4, E4R3-N1 and E4R3-N2 are fixed on UAT. Still open:

| Id               | What                                                                                                                                                                                            | Class                      |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| E3R3-N2          | The #868 payable-days rule that specs 93/94 now encode                                                                                                                                          | Finance owner confirmation |
| E3R3-N3 residual | Reset-link reuse not re-checked on UAT; reset links for realm users without a full name may stay reusable until they finish the profile form                                                    | Security/IAM follow-up     |
| #905 follow-ups  | Realm-config guard for single-use links; no resend after a failed invite email; invite and directory permission checks differ; one-word name fallback; API-made invites not on the Users screen | Follow-ups on #905         |
| E4R3-O1          | Add meeting Staff field unavailable for a teacher (not re-checked since e4r3)                                                                                                                   | UX observation             |
| E3R2-N1          | Other tasks write to the Sunrise fixture tenant                                                                                                                                                 | Owner decision             |
| —                | `GET /classes` tie-breaker; teacher class picker lists all classes (37)                                                                                                                         | Owner decision             |
| H1-H4            | t12 seed and harness follow-ups                                                                                                                                                                 | Harness                    |

`docs/testing/uat/UAT_ENVIRONMENT.md` (status line) and row E3 of `docs/testing/uat/UAT_RELEASE_PLAN.md` still describe the e3r2 result on f0afbdaa; moving them to this result is a follow-up (D-UFG-C03).

## 8. Environment limits

- Loopback only; testers need SSH access to the host.
- Provider integrations are emulated. No real Razorpay, MSG91, SES or FCM account or key exists.
- UAT TLS uses a UAT-internal CA trusted only by clients given `ca.crt`.
- PHI and webhook encryption use local KMS stubs.
- Every tunnel user reaches the gateway from the same bridge address, so per-IP rate limits and audit IPs show one address. Do not run the nightly while testers are active.
- Absence alerts run on the in-process bus; an alert in flight when the gateway stops is lost (D-UFG-F04).
- Backups and their key are on the same host, with no offsite copy.
- The Keycloak admin is Keycloak's temporary bootstrap account.

## 9. Owner-only actions (EXTERNALLY_BLOCKED)

| Action                                                                                                         | Status                 |
| -------------------------------------------------------------------------------------------------------------- | ---------------------- |
| Real provider keys: Razorpay, MSG91, AWS SES and FCM sandbox accounts, and certification of X1-X4 against them | **EXTERNALLY_BLOCKED** |
| X5 public exposure: AWS security group, public DNS, public TLS certificate                                     | **EXTERNALLY_BLOCKED** |
| Production AWS values                                                                                          | **EXTERNALLY_BLOCKED** |
| E4 signature                                                                                                   | **EXTERNALLY_BLOCKED** |

Owner decisions still open: the items in section 7, and confirmation of every delegated decision in section 5 of the E4 sign-off pack (all marked "confirm at E4"). Carried from earlier handovers and not re-checked since: FU-T1-C (tenant-B logout lands on the Sunrise login), FU-T1-D1 and FU-T1-D2 (registrar fees read, `admissions_officer` admissions access), and linking `uat-b-teacher`.

The E4 checklist is in `docs/testing/uat/E4-signoff-pack.md`.
