# ProctiraERP UAT handover (26 Dec 2026)

For the owner and the UAT testers. This file names secrets but holds no secret values. It replaces the 12 Dec handover (deployed `f0afbdaa`). Evidence lives on the UAT host under `/home/ec2-user/ProctiraErp/.agents/tasks/`, not in this repository. Emulated provider results are labelled "MET (emulated)".

| Item                                | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Deployed commit on the UAT stack    | `1d657e0476d5d3310bb6badbd7e43f03fdd60693` (PR #890), image tag `uatenv-1d657e0476d5`, deployed 2026-12-25T08:20:08Z. Push CI on that sha green: CI 51739550741, Definition of Done 51739550691, E2E Backend Ready 51739550771, Supply Chain 51739550688, Helm Template 51739550710, Observability Config 51739550704. All 9 app images carry that revision label. Migrations PASS (244 db/sql verified, 8 new: 371-378, plus Prisma `20261214_prc_l350_numeric_marks`); `proctira_app` is NOSUPERUSER NOBYPASSRLS |
| Previous commit (kept for rollback) | `f0afbdaa3960145d357ec741c61f75992f29ac4c` (PR #865). Backup before the redeploy: `ProctiraErp-uat-environment-ec2/backups/proctira-20261225T075640Z.dump.gpg`. Migrations are forward-only                                                                                                                                                                                                                                                                                                                        |
| `main` when this was written        | `c4277a942109647103e9c1967c1978c38d213150` (PR #902), push CI green (CI 51823386241, Definition of Done 51823386218, E2E Backend Ready 51823386157, Supply Chain 51823386106). It is ahead of the deployed commit by #901 and #902, which are not deployed. The closeout PR (`fix/uat-final-closeout`: these docs and the E3R3-N1 nightly runner fix) is not deployed                                                                                                                                              |
| E3 status                           | **PARTIAL on 1d657e04**: items 1-8 MET; X1, X2, X4 MET (emulated); item 9 and X3 NOT MET; X5 EXTERNALLY_BLOCKED; UAT TLS PASS 13/13. E3 is not PASSED                                                                                                                                                                                                                                                                                                                                                              |
| E4 status                           | Not signed (EXTERNALLY_BLOCKED). An AI-run rehearsal exists (section 6). The owner sign-off pack is `docs/testing/uat/E4-signoff-pack.md`                                                                                                                                                                                                                                                                                                                                                                          |
| Evidence                            | Current: `ProctiraErp-uat-final-gaps-2026-12-12/redeploy.md`, `e3r3/evidence.md`, `e3r3/new-defects.md`, `e4r3/results.md`. History: `ProctiraErp-finish-up-2026-11-30/e3r2/`, `e4r2/` (f0afbdaa) and `e3/`, `e4/` (c47e3e10)                                                                                                                                                                                                                                                                                      |

## 1. Fix PRs in the deployed build

Merged in this run (UAT final gaps):

| PR                                      | Merge sha                                  | Scope                                                                                                                                                               |
| --------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #877 (`fix/uat-final-e2e-harness-seed`) | `0ca9f25c183fd80f3bea446f13ef9c49ca883158` | Fees live: staff `cash`/`upi`/`card` are counter tenders recorded directly (D-UFG-01); spec 41 uses `cash`; UAT nurse staff row and ACTIVE assignment (AIT-T12-001) |
| #878 (`fix/aitest-other-web`)           | `20fdc00d8191f1bbe17f1028e3cfb8f73ecff2b7` | AIT-T12-008 teacher timetable names, AIT-T12-009/010/011 messages and class labels, AIT-T11 accessibility fixes                                                     |
| #890 (`feat/uat-final-notify-auth`)     | `1d657e0476d5d3310bb6badbd7e43f03fdd60693` | X2 absence-alert SMS, X3 web forgot-password through Keycloak, Keycloak invite emails, UAT Keycloak admin service account                                           |

Earlier fix PRs in the build (listed in the 12 Dec handover): #843, #855, #851, #866, #862, #857, #863, #865. Also merged between f0afbdaa and 1d657e04: #860, #867, #868, #869, #870, #872, #873, #874, #875, #876, #891, #899.

## 2. URLs and how to reach them

The stack runs on the EC2 build host, compose project `proctira-uatenv`. Every published port listens on `127.0.0.1` only (`e3r3/evidence/uatenv-after.txt`), so you reach it through an SSH tunnel. There is no public access (X5).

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

Any other host name answers `421 Misdirected Request`.

## 3. Test accounts by role

Passwords are generated on the host and stored only in
`/home/ec2-user/ProctiraErp/.agents/tasks/ProctiraErp-uat-environment-ec2/secrets/uat-users.tsv`
(mode 600). Ask the host operator for a password; do not copy the file off the host. The 25 Dec redeploy re-applied all 31 users (17 role users below and 14 Playwright harness users).

| Username                                  | Role                                 | Use it for                                                                                                                                                                                              | Sign in at    |
| ----------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `uat-platform-admin@proctira-uat.test`    | `super-admin`                        | platform admin inside the school web                                                                                                                                                                    | tenant A      |
| `uat-tenant-admin@proctira-uat.test`      | `admin`                              | school administrator. The Users screen's "Invite user" sends no email today (E4R3-N1)                                                                                                                   | tenant A      |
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

Test data: the Sunrise demo seed plus UAT-only detail records. The 25 Dec restore drill counted 11 tenants, 17 institutions, 4,018 students and 387 staff across the database (other tasks also write to UAT; the source of the growth since 10 Dec was not established). Everything is fictional. The E3 and E4 runs left test rows behind (attendance, substitutions, a registration application, X1 invoices with receipts `RCP-20261225-000005`/`-000006` and refunds, absence and present marks, notifications, invite rows, persona-tagged records from runs `b173d6` and `a45e2b`/`kefocl`).

## 4. What to test per module

Use the user manual as the script: `/home/ec2-user/ProctiraErp/.agents/tasks/ProctiraErp-user-manual-2026-11-26/Proctira_User_Manual.docx`. For each module, sign in as the role, do the chapter's "Common tasks", and check that a role outside the module gets "Access denied". Record each failure with the URL, the account, the time and a screenshot.

Notes that changed since 12 Dec:

- **Fees (ch. 12):** staff counter payments (cash, UPI, card) are recorded directly in live mode (D-UFG-01). Parent online payment, the signed webhook, the receipt and a refund work against the **Razorpay emulator only** (X1 MET (emulated)).
- **Attendance and communication (ch. 7, ch. 18):** when a school has set an absence-alert SMS template and a guardian has turned on attendance SMS, marking a student ABSENT for today sends one SMS per day to linked guardians (X2 MET (emulated)). SMS goes to the MSG91 emulator and email to the SES emulator or Mailpit. Nothing reaches a real phone or inbox. There is no web screen for the absence-alert setting.
- **Getting started (ch. 1):** Keycloak "Forgot password" and the web `/forgot-password` page both send a reset mail to Mailpit, and the link opens the Keycloak update-password page (MET (emulated)). Invites sent through the invite API are mailed, but the link keeps working after the password is set (E3R3-N3, security, open), and Keycloak then asks for profile fields (E3R3-N4). The Users screen's "Invite user" creates an invited row but sends no email (E4R3-N1, open).
- **Health (ch. 17):** `uat-nurse` can record allergies, view the health profile and log visits at Mayur Vihar (e4r3 PASS). A nurse needs an ACTIVE staff assignment at the school (onboarding note, D-UFG-E4).
- **Timetable (ch. 3):** a teacher sees the timetable grid with teacher names (AIT-T12-008 fixed). The Add meeting form's Staff field still says "Staff directory is unavailable" for a teacher (E4R3-O1).
- **Admissions (ch. 6):** drafting an offer with no seat row now says to add seats in the Seat matrix (AIT-T12-009).
- **Staff (ch. 11):** approving a leave with no balance says HR must set the balance first (AIT-T12-010). No web screen sets leave balances. The payroll export's payable days are calendar days paid minus loss-of-pay days (#868).
- **Mobile push (ch. 26):** device registration and push reach the FCM emulator only (X4 MET (emulated)). The mobile app is not deployed on this stack.

## 5. E3 result on 1d657e04 (run 2026-12-25)

Source: `ProctiraErp-uat-final-gaps-2026-12-12/e3r3/evidence.md`.

| #   | Item                                                 | Result                 | Key numbers                                                                                                                                                                                                           |
| --- | ---------------------------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Health checks                                        | **MET**                | 45/45 probes, including 3 HTTPS probes. No manual restart                                                                                                                                                             |
| 2   | All role users: login, home, active and idle refresh | **MET**                | 16/16 E3 role users; platform operator console login and refresh PASS; refusals correct                                                                                                                               |
| 3   | 209-route render pass                                | **MET**                | 205 PASS / 4 FAIL, the 4 known rows, no regression                                                                                                                                                                    |
| 4   | Secondary-app pass                                   | **MET**                | 33 PASS / 0 FAIL / 1 SKIP                                                                                                                                                                                             |
| 5   | Cross-tenant, both ways                              | **MET**                | 36/36 PASS                                                                                                                                                                                                            |
| 6   | Registration journey                                 | **MET**                | 5/5, 1 CI-only skip                                                                                                                                                                                                   |
| 7   | Attendance (teacher) and substitution                | **MET**                | first chain run, pinned to the seeded 7-A by default (E3R2-N3 harness fix)                                                                                                                                            |
| 8   | Backup and restore drill                             | **MET**                | restore into a scratch DB, counts PASS                                                                                                                                                                                |
| 9   | Playwright nightly against UAT                       | **NOT MET**            | 477 selected: 473 passed, 2 failed, 2 skipped; 75/77 specs. Failures `93:331`, `94:460` are test defects from #868 (E3R3-N2). The documented runner stopped before Playwright (E3R3-N1, fixed on the closeout branch) |
| X1  | Online fee payment, webhook, receipt, refund         | **MET (emulated)**     | Razorpay emulator                                                                                                                                                                                                     |
| X2  | Absence-alert SMS (OTP per decision D-UFG-03)        | **MET (emulated)**     | MSG91 emulator captured the alert                                                                                                                                                                                     |
| X3  | Invite or password-reset email and link              | **NOT MET**            | reset, SES email and web forgot-password MET (emulated); invite link reusable after use (E3R3-N3)                                                                                                                     |
| X4  | Push to a registered device                          | **MET (emulated)**     | FCM emulator                                                                                                                                                                                                          |
| X5  | Public exposure                                      | **EXTERNALLY_BLOCKED** | no security group, DNS or public certificate change                                                                                                                                                                   |
| —   | UAT TLS (loopback, UAT CA)                           | **PASS 13/13**         | loopback only; says nothing about X5                                                                                                                                                                                  |

All 10 repeating e3r2 failures (`16d:26`, `16e:54/64/80`, `20c:37`, `41:239`, `67:314`, `91:198`, `92:476`, `94:342`) and the intermittent `91:367` pass in the full nightly; no allowlist entry was added.

## 6. AI E4 rehearsal on 1d657e04 (run 2026-12-25/26, not owner sign-off)

Source: `ProctiraErp-uat-final-gaps-2026-12-12/e4r3/results.md`. Payment, refund, SMS and email results are MET (emulated).

| Role              | Tasks  | Passed (with drift) | Failed | Blocked | Steps passed / steps |
| ----------------- | ------ | ------------------- | ------ | ------- | -------------------- |
| Teacher           | 6      | 4 (2)               | 2      | 0       | 29 / 33              |
| Registrar         | 5      | 4 (1)               | 1      | 0       | 21 / 26              |
| Bursar            | 6      | 6 (2)               | 0      | 0       | 40 / 40              |
| Principal         | 9      | 6 (2)               | 1      | 2       | 56 / 74              |
| Nurse             | 5      | 4 (1)               | 0      | 1       | 23 / 24              |
| Librarian         | 4      | 4 (1)               | 0      | 0       | 18 / 18              |
| Warden            | 5      | 4 (1)               | 1      | 0       | 38 / 38              |
| Parent            | 6      | 5 (0)               | 0      | 1       | 11 / 15              |
| Student           | 5      | 5 (0)               | 0      | 0       | 10 / 10              |
| Platform operator | 3      | 1 (0)               | 2      | 0       | 6 / 13               |
| **Total**         | **54** | **43 (10)**         | **7**  | **4**   | **252 / 291**        |

At f0afbdaa (e4r2): 40 (9) completed, 8 failed, 6 blocked, 246 / 291 steps. Extra journeys: parent web forgot-password and absence-alert SMS PASS (emulated); tenant-admin Users-screen invite FAIL (E4R3-N1); API invite link reuse FAIL (E3R3-N3).

### AIT-T12 findings

| Finding                         | State on UAT 1d657e04                            |
| ------------------------------- | ------------------------------------------------ |
| AIT-T12-001                     | FIXED (#877): nurse tasks pass                   |
| AIT-T12-003                     | STALE (duplicate of #828 E2E-N4); not reproduced |
| AIT-T12-008                     | FIXED (#878): teacher view-timetable passes      |
| AIT-T12-009, 010, 011           | FIXED (#878): direct probes pass                 |
| AIT-T12-002, 004, 005, 006, 007 | Fixed earlier (#828, #865)                       |

Seed and harness follow-ups without a PR: H1 (teacher section), H2 (sign-out name), H3 (search before picking), H4 (aitest-only tenant), H5 (warden assign-bed reuses a student who still holds a bed from the previous run, E4R3-N2).

## 7. Open items

| Id      | What                                                                     | Class                                                                                                 |
| ------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| E3R3-N1 | Nightly runner reads the rate limit from the exempt `/health/live`       | Fixed on the closeout branch (`fix/uat-final-closeout`); not merged or deployed when this was written |
| E3R3-N2 | Specs 93/94 expect `payable 1.5` after #868                              | Test defect; keeps item 9 NOT MET                                                                     |
| E3R3-N3 | Invite (and probably reset) action link usable after the password is set | Security; keeps X3 NOT MET                                                                            |
| E3R3-N4 | Invitee must fill a Keycloak profile form                                | UX, low                                                                                               |
| E4R3-N1 | Users screen invite sends no email; two invite lists                     | Product; keeps X3 NOT MET                                                                             |
| E4R3-O1 | Add meeting Staff field unavailable for a teacher                        | UX observation                                                                                        |
| E3R2-N1 | Other tasks write to the Sunrise fixture tenant                          | Owner decision                                                                                        |
| —       | `GET /classes` tie-breaker; teacher class picker lists all classes       | Owner decision                                                                                        |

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
