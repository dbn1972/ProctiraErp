# E4 sign-off pack: ProctiraERP UAT (updated 2026-12-26)

For the owner. This pack prepares E4. It is not E4: E4 is the owner's own acceptance, and an agent cannot give it. Nothing in this pack counts as owner sign-off.

Evidence lives on the UAT host, not in this repository. Paths are relative to `/home/ec2-user/ProctiraErp/.agents/tasks/ProctiraErp-uat-final-gaps-2026-12-12/` unless they start with `/` or name another task folder. Secrets are named, never shown. Emulated provider results are labelled "MET (emulated)": they ran against local emulators, not real providers.

|                                   |                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deployed on UAT                   | `1d657e0476d5d3310bb6badbd7e43f03fdd60693` (#890), tag `uatenv-1d657e0476d5`, deployed 2026-12-25T08:20:08Z. Push CI on that sha: CI 51739550741, Definition of Done 51739550691, E2E Backend Ready 51739550771, Supply Chain 51739550688, Helm Template 51739550710, Observability Config 51739550704, all green (`redeploy.md`)                                 |
| Rollback target                   | `f0afbdaa3960145d357ec741c61f75992f29ac4c` (#865). Its release and images are kept. Backup taken before the redeploy: `ProctiraErp-uat-environment-ec2/backups/proctira-20261225T075640Z.dump.gpg`. Migrations are forward-only, so f0afbdaa would run against the 371-378 schema                                                                                 |
| origin/main when this was written | `c4277a942109647103e9c1967c1978c38d213150` (#902), push CI green (CI 51823386241, Definition of Done 51823386218, E2E Backend Ready 51823386157, Supply Chain 51823386106). It is ahead of the deployed sha by #901 and #902, which are not deployed. The closeout PR on `fix/uat-final-closeout` (this file, plus the E3R3-N1 runner fix) is not deployed either |
| Current E3 result                 | `e3r3/evidence.md` (run 2026-12-25 on 1d657e04)                                                                                                                                                                                                                                                                                                                   |
| Current AI E4 rehearsal           | `e4r3/results.md` (run 2026-12-25/26 on 1d657e04)                                                                                                                                                                                                                                                                                                                 |
| New findings                      | `e3r3/new-defects.md` (E3R3-N1 to N4, E4R3-N1 to N3, E4R3-O1)                                                                                                                                                                                                                                                                                                     |
| History (not current)             | f0afbdaa: `ProctiraErp-finish-up-2026-11-30/e3r2/evidence.md`, `e4r2/results.md`. c47e3e10: `ProctiraErp-finish-up-2026-11-30/e3/evidence.md`, `e4/results.md`                                                                                                                                                                                                    |

## 1. Fix PRs merged in this run (all in the deployed build)

| PR   | Branch                           | Merge sha                                  | Scope                                                                                                                                                                                                                            |
| ---- | -------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #877 | `fix/uat-final-e2e-harness-seed` | `0ca9f25c183fd80f3bea446f13ef9c49ca883158` | Fees live: staff counter tenders (cash, UPI, card) settle offline (D-UFG-01); spec `41` pays with `cash` (D-UFG-02); UAT seed and link give `uat-nurse` a staff row and an ACTIVE Mayur Vihar assignment (AIT-T12-001, D-UFG-09) |
| #878 | `fix/aitest-other-web`           | `20fdc00d8191f1bbe17f1028e3cfb8f73ecff2b7` | AIT-T12-008 (teacher timetable through `GET /api/v1/timetable/staff-names`), AIT-T12-009, 010, 011 copy and labels, AIT-T11-001 to 016 web accessibility fixes                                                                   |
| #890 | `feat/uat-final-notify-auth`     | `1d657e0476d5d3310bb6badbd7e43f03fdd60693` | X2 absence-alert SMS to linked guardians (D-UFG-04/05); X3 anonymous `POST /api/v1/auth/forgot-password` through Keycloak (D-UFG-06); Keycloak invite emails (D-UFG-07); UAT Keycloak admin service account (D-UFG-08)           |

Also merged to main between f0afbdaa and 1d657e04, and so in the deployed build: #860, #867, #868, #869, #870, #872, #873, #874, #875, #876, #891, #899.

## 2. What was verified (E3 on 1d657e04)

Source: `e3r3/evidence.md`. Each result is copied from that file.

| #   | Item                                                                                          | Result                    | Key numbers                                                                                                                                                                                                                                                                                                                     | Evidence                                                       |
| --- | --------------------------------------------------------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| 1   | Health checks                                                                                 | **MET**                   | 45/45 probes, including 3 HTTPS probes on 127.0.0.1:29043. No manual stack restart was done                                                                                                                                                                                                                                     | `e3r3/evidence/smoke/health.json`                              |
| 2   | All role users incl. platform operator and health_admin: login, home, active and idle refresh | **MET**                   | 16/16 E3 role users; 31-row matrix identical to e3r2. Platform operator console login and refresh PASS. Cross-app refusals correct                                                                                                                                                                                              | `e3r3/evidence/smoke/auth-matrix.json`, `console-auth.json`    |
| 3   | 209-route render pass                                                                         | **MET**                   | 205 PASS / 4 FAIL, the 4 known rows, no regression                                                                                                                                                                                                                                                                              | `e3r3/evidence/smoke/render-pass.json`                         |
| 4   | Secondary-app pass                                                                            | **MET**                   | 33 PASS / 0 FAIL / 1 SKIP (`/plugins/[id]`, no plugin submissions)                                                                                                                                                                                                                                                              | `e3r3/evidence/smoke/secondary-pass.json`                      |
| 5   | Cross-tenant, gateway and screen, both ways                                                   | **MET**                   | 36/36 PASS                                                                                                                                                                                                                                                                                                                      | `e3r3/evidence/smoke/cross-tenant.json`                        |
| 6   | Registration journey                                                                          | **MET**                   | 5/5 runnable tests, 1 CI-only skip                                                                                                                                                                                                                                                                                              | `e3r3/evidence/playwright/registration-journey.json`           |
| 7   | Attendance (teacher) and substitution                                                         | **MET** (first chain run) | Pinned to the seeded 7-A by default; the assignment check passed (E3R2-N3 harness fix). 38 rows saved and read back; substitution saved; double booking 409                                                                                                                                                                     | `e3r3/evidence/smoke/attendance-substitution.json`             |
| 8   | Backup and restore drill                                                                      | **MET**                   | Restore into a scratch DB, counts PASS, scratch dropped                                                                                                                                                                                                                                                                         | `e3r3/evidence/smoke/restore-drill.log`                        |
| 9   | Playwright nightly against UAT                                                                | **NOT MET**               | 477 selected: 473 passed, 2 failed, 2 skipped; 75/77 specs green or fully allowlisted. All 10 e3r2 repeats and `91:367` now pass. The 2 failures (`93:331`, `94:460`, E3R3-N2) are test defects from #868. The documented runner exited 2 before Playwright (E3R3-N1); the run used a wrapper with the same specs and arguments | `e3r3/evidence/e2e-nightly/nightly.json`, `rerun/summary.json` |
| X1  | Parent pays a fee invoice online, signed webhook, receipt, refund                             | **MET (emulated)**        | Razorpay emulator, HTTP and TLS gateway runs                                                                                                                                                                                                                                                                                    | `e3r3/evidence/x1-x4/x-results.md`                             |
| X2  | Absence-alert SMS delivered via the emulator (OTP per decision D-UFG-03)                      | **MET (emulated)**        | MSG91 emulator captured the absence alert for the guardian phone; gateway logged `outcome=sent`                                                                                                                                                                                                                                 | `e3r3/evidence/x1-x4/x-results.md`                             |
| X3  | Invite or password-reset email delivered, and its link works                                  | **NOT MET**               | Keycloak reset, SES app email and web `/forgot-password` are MET (emulated). The invite mail arrives, but its link still opens the update-password form after the password was set (E3R3-N3)                                                                                                                                    | `e3r3/evidence/x1-x4/x-results.md`, `x3d-diag.json`            |
| X4  | Push to a registered device token                                                             | **MET (emulated)**        | FCM emulator                                                                                                                                                                                                                                                                                                                    | `e3r3/evidence/x1-x4/x-results.md`                             |
| X5  | Public exposure                                                                               | **EXTERNALLY_BLOCKED**    | No security group, DNS or public certificate change was made                                                                                                                                                                                                                                                                    | none                                                           |
| —   | UAT TLS (loopback, UAT-internal CA)                                                           | **PASS 13/13**            | Loopback only. Says nothing about X5                                                                                                                                                                                                                                                                                            | `e3r3/evidence/tls/tls-results.md`                             |

E3 is **PARTIAL**, not PASSED: 8 MET, 3 MET (emulated) (X1, X2, X4), 2 NOT MET (item 9, X3), 1 EXTERNALLY_BLOCKED (X5). Against e3r2 on f0afbdaa: X2 moved from FAIL to MET (emulated); item 9 improved from 466/11 (69/77 specs) to 473/2 (75/77) and stays NOT MET; X3 moved from MET (emulated) to NOT MET because the new single-use link check fails; everything else is the same.

## 3. Per-finding status (the six gaps of this run)

| Gap | Finding                                                                       | Status                                         | Evidence / fix                                                                                                                          |
| --- | ----------------------------------------------------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 7 nightly test defects `16d:26`, `16e:54/64/80`, `20c:37`, `67:314`, `94:342` | **FIXED** (#872)                               | Pass in the full e3r3 nightly                                                                                                           |
| 1   | `41:239` (sandbox tender)                                                     | **FIXED** (#877)                               | Pass in the e3r3 nightly                                                                                                                |
| 1   | `91:198`, `92:476` (staff counter UPI in live mode)                           | **FIXED** (#877, D-UFG-01)                     | Pass in the e3r3 nightly                                                                                                                |
| 1   | `91:367` (intermittent timeout)                                               | Passed, no change                              | e3r3 nightly; cause not established                                                                                                     |
| 1   | E3R3-N1 nightly runner preflight on `/health/live`                            | **FIXED on branch, not merged or deployed**    | Closeout PR `fix/uat-final-closeout`: failing-first test, live UAT check (`closeout/evidence.md`)                                       |
| 1   | E3R3-N2 specs `93:331`, `94:460` expect `payable 1.5` after #868              | **OPEN** (test defect)                         | Keeps item 9 NOT MET. A finance reviewer should confirm the #868 payable-days semantics                                                 |
| 2   | X2 absence-alert consumer                                                     | **FIXED** (#890), X2 **MET (emulated)**        | e3r3 X2, e4r3 parent absence alert                                                                                                      |
| 2   | X2 SMS OTP over HTTP                                                          | Decision D-UFG-03 (not required at sign-in)    | No behaviour change                                                                                                                     |
| 3   | Web `/forgot-password` endpoint                                               | **FIXED** (#890), X3c **MET (emulated)**       | e3r3 X3c, e4r3 parent browser journey                                                                                                   |
| 3   | Invites not emailed                                                           | **PARTIAL** (#890)                             | API invite mail is delivered. E3R3-N3 (link reusable after the password is set) is **OPEN**, security                                   |
| 3   | E4R3-N1 web Users screen invite sends no email                                | **OPEN** (product)                             | The screen posts `POST /api/v1/tenant/users`, not the emailing `/tenant/users/invite`; the two lists differ                             |
| 3   | E3R3-N4 invitee must fill a profile form                                      | **OPEN** (low, UX)                             | Keycloak "Update Account Information" after the password                                                                                |
| 4   | AIT-T12-001 uat-nurse staff binding                                           | **FIXED** (#877, D-UFG-09)                     | e4r3 nurse record-allergy, health-profile, log-visit PASS                                                                               |
| 5   | AIT-T12-003                                                                   | **STALE** (duplicate of #828 E2E-N4, D-UFG-10) | Not reproduced in e4r3                                                                                                                  |
| 5   | AIT-T12-008 teacher timetable                                                 | **FIXED** (#878, D-UFG-11)                     | e4r3 teacher view-timetable PASS. E4R3-O1: Add meeting's Staff field shows "Staff directory is unavailable" for a teacher (observation) |
| 5   | AIT-T12-009, 010, 011                                                         | **FIXED** (#878)                               | e4r3 direct probes PASS each                                                                                                            |
| 6   | E3R2-N3 attendance harness class pick                                         | **FIXED** (task-folder harness, D-UFG-13)      | e3r3 item 7 MET on the first run                                                                                                        |

Other open items found in e4r3: E4R3-N2 (warden assign-bed script not rerunnable on persistent UAT data, harness H5) and E4R3-N3 (an e4r2 evidence-method correction, no product impact).

## 4. AI E4 rehearsal per role (1d657e04)

Source: `e4r3/results.md`, persona run 2026-12-25 18:48:55Z to 19:03:44Z, plus X2/X3 journeys and finding probes on 2026-12-26. This is an AI run of the t12 persona suite against the user manual. It is not owner acceptance. Payment, refund, SMS and email results are **MET (emulated)**.

| Role (UAT user)                             | Tasks  | Passed (with drift) | Failed | Blocked | Steps passed / steps | Change vs e4r2                                              |
| ------------------------------------------- | ------ | ------------------- | ------ | ------- | -------------------- | ----------------------------------------------------------- |
| Teacher (`uat-teacher`)                     | 6      | 4 (2)               | 2      | 0       | 29 / 33              | +1: view-timetable (AIT-T12-008)                            |
| Registrar (`uat-registrar`)                 | 5      | 4 (1)               | 1      | 0       | 21 / 26              | same                                                        |
| Bursar (`uat-bursar`)                       | 6      | 6 (2)               | 0      | 0       | 40 / 40              | same                                                        |
| Principal (`uat-principal`)                 | 9      | 6 (2)               | 1      | 2       | 56 / 74              | same                                                        |
| Nurse (`uat-nurse`)                         | 5      | 4 (1)               | 0      | 1       | 23 / 24              | +3: record-allergy, health-profile, log-visit (AIT-T12-001) |
| Librarian (`uat-librarian`)                 | 4      | 4 (1)               | 0      | 0       | 18 / 18              | same                                                        |
| Warden (`uat-warden`)                       | 5      | 4 (1)               | 1      | 0       | 38 / 38              | −1: assign-bed (H5, data left by e4r2)                      |
| Parent (`uat-parent`)                       | 6      | 5 (0)               | 0      | 1       | 11 / 15              | same                                                        |
| Student (`uat-student`)                     | 5      | 5 (0)               | 0      | 0       | 10 / 10              | same                                                        |
| Platform operator (`uat-platform-operator`) | 3      | 1 (0)               | 2      | 0       | 6 / 13               | same                                                        |
| **Total**                                   | **54** | **43 (10)**         | **7**  | **4**   | **252 / 291**        | e4r2: 40 (9) / 8 / 6, 246 / 291                             |

Journeys outside the t12 tasks: parent web forgot-password PASS (emulated); parent absence-alert SMS PASS (emulated); tenant-admin invite from the Users screen FAIL (E4R3-N1); API invite link reuse FAIL (E3R3-N3).

Failed and blocked tasks (`e4r3/results.md` section 2): teacher:enter-grade (seed H1) blocks principal:publish-grade; teacher:sign-out (harness H2); registrar:record-leave (harness H3) blocks principal:approve-leave; principal:issue-invoice (harness H3) blocks parent:fees; platform-operator:tenants-list and suspend-reactivate (harness H4; AIT-T12-002 did not reproduce); warden:assign-bed (harness/data H5); nurse:phi-access-log blocked by design. No task failed because of a product regression. Not covered by the suite: mobile app, install wizard, developer portal, public website and registration portal journeys.

## 5. Delegated decisions to confirm at E4

Source: `/home/ec2-user/ProctiraErp/.agents/tasks/ProctiraErp-uat-environment-ec2/OWNER_DELEGATED_DECISIONS_2026-11-26.md`. The orchestrator took these under owner delegation. Each is marked "confirm at E4" and must be confirmed or reversed by the owner.

Earlier rounds (unchanged): D09, D10/D24, D17, D19, D23, D26, PRC-L225, PRC-M515/AIT-T03-003, D36 platform audit tenant, platform privacy deny, emulators with UAT-only test secrets, loopback UAT TLS, deferred major Dependabot upgrades, owner PRs #692/#630, branch cleanup after verified merge, the 2026-12-09 X2/X4 and nightly decisions.

This run (UAT final gaps, 2026-12-12 to 2026-12-26):

| Id                               | Decision taken                                                                                                                                                                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D-UFG-01, E1, E5                 | In fees live mode, staff `cash`/`upi`/`card` payments on both staff payment routes are counter tenders recorded directly; parent and student self-pay keep the PSP path; `reference` stays optional and the row looks like a PSP payment (finance follow-up) |
| D-UFG-02                         | Spec `41` pays with the staff `cash` tender                                                                                                                                                                                                                  |
| D-UFG-03                         | SMS OTP at sign-in is not required; X2 acceptance is the absence-alert SMS                                                                                                                                                                                   |
| D-UFG-04, 05, N01, N02, F04, N06 | Absence-alert SMS: ABSENT for today, actively linked guardians, tenant opt-in through `absenceAlertSmsTemplateId`, guardian attendance-SMS opt-in and quiet hours, one SMS per student per day, in-process bus (not durable), ids-only logs                  |
| D-UFG-06, N03, F01, F02, F03     | Anonymous non-enumerating forgot-password through Keycloak, tenant from the Host, signed browser IP for the per-IP bucket, visible generic 429, per-account cooldown and daily cap                                                                           |
| D-UFG-07 (amended)               | Keycloak invite email; `emailSent: true` means accepted for delivery; role not granted in Keycloak; invite address squatting (F7) kept as a residual                                                                                                         |
| D-UFG-08, N04                    | UAT Keycloak admin service account `proctira-admin-api` (`view-users`, `manage-users`, `kc-admin-api` scope), gateway-only keys                                                                                                                              |
| D-UFG-09, E2, E4                 | UAT nurse staff row and assignment (role `school_nurse`), link guard; nurse onboarding note for the manual                                                                                                                                                   |
| D-UFG-10                         | AIT-T12-003 recorded STALE                                                                                                                                                                                                                                   |
| D-UFG-11, W1, W2, W3             | Staff-names read for staff roles; notice only when both reads fail; #878 review follow-ups kept                                                                                                                                                              |
| D-UFG-12                         | `fix/aitest-other-web` shipped whole in #878                                                                                                                                                                                                                 |
| D-UFG-13, E3                     | e3r3 attendance smoke pins 7-A and fails rather than trying another class                                                                                                                                                                                    |
| D-UFG-14                         | No migrations in this run                                                                                                                                                                                                                                    |
| D-UFG-N05                        | X2 checker falls back to `uat-tenant-admin` as marker                                                                                                                                                                                                        |
| D-UFG-F05                        | X3c/X3d checks require the public auth host and a single-use invite link                                                                                                                                                                                     |
| D-UFG-C01                        | The closeout PR's code change is the E3R3-N1 runner fix                                                                                                                                                                                                      |
| D-UFG-C02                        | These docs are tracked under `docs/testing/uat/`                                                                                                                                                                                                             |
| D-UFG-C03                        | The release-plan E3 row and the `UAT_ENVIRONMENT.md` status line still describe e3r2 on f0afbdaa; moving them is a follow-up                                                                                                                                 |

Open owner or specialist decisions that were not delegated:

- E3R3-N3: make invite and reset links single-use after the action completes (security/IAM). X3 stays NOT MET until the check passes.
- E4R3-N1: have the Users screen invite use the emailing route, and make the two invite lists consistent.
- E3R3-N2: confirm the #868 payable-days semantics, then fix specs 93/94.
- E3R3-N4: set the profile fields at invite, or document the extra step.
- E4R3-O1: hide Add meeting for roles that cannot create meetings, or feed its Staff field from the staff-names read.
- E3R2-N1 (writes to the Sunrise fixture tenant by other tasks), the `GET /classes` tie-breaker and the teacher's unscoped class picker, harness follow-ups H1-H5.

## 6. Owner-only actions (EXTERNALLY_BLOCKED)

| Action                                                                                                                 | Status                 | Why it is owner-only                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------------------------------------------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Real provider keys: Razorpay, MSG91, AWS SES and Firebase (FCM) sandbox accounts, and X1-X4 certification against them | **EXTERNALLY_BLOCKED** | Sign-up, KYC and identity steps need a human. Env var names (from `docs/testing/uat/UAT_PROVIDER_EMULATORS_AND_TLS.md`): `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `MSG91_AUTH_KEY`, `MSG91_TEMPLATE_ID`, `SES_REGION`, `SES_FROM_ADDRESS`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `FCM_PROJECT_ID`, `FCM_CLIENT_EMAIL`, `FCM_PRIVATE_KEY`. Switching UAT from the emulators to real keys has not been exercised |
| X5 public exposure: AWS security group, public DNS, public TLS certificate                                             | **EXTERNALLY_BLOCKED** | The orchestrator does not change AWS network permissions or DNS                                                                                                                                                                                                                                                                                                                                                                                    |
| Production AWS values (accounts, secrets, KMS, endpoints)                                                              | **EXTERNALLY_BLOCKED** | Owner accounts and credentials                                                                                                                                                                                                                                                                                                                                                                                                                     |
| E4 signature                                                                                                           | **EXTERNALLY_BLOCKED** | Owner acceptance cannot be delegated                                                                                                                                                                                                                                                                                                                                                                                                               |

## 7. Not verified

- Any real provider behaviour. Every X result and the bursar payment and refund ran against local emulators only.
- A full nightly through the fixed runner (E3R3-N1 fix is not deployed), and specs 93/94 with a fix for E3R3-N2.
- Whether the web forgot-password link (X3c) is also reusable after use, and whether a reopened invite link can set a second password.
- The X2 absence alert end to end over the TLS gateway endpoint (the TLS run was suppressed by the once-per-day rule).
- Whether E3R3-N2 explains the scheduled `E2E Backend Ready` failures on main (2026-12-21..24).
- A manual restart of every service for item 1; admin-console writes; `/plugins/[id]`.
- #901 and #902 on UAT (merged after the deploy).

---

## One-page E4 sign-off checklist

Sign-off commit: `1d657e0476d5d3310bb6badbd7e43f03fdd60693` (or a later redeployed main sha: ____________ with green push CI run ____________)

**A. E3 state (from `e3r3/evidence.md`)**

- [ ] I accept E3 as PARTIAL: items 1-8 MET; X1, X2, X4 MET (emulated); UAT TLS PASS 13/13.
- [ ] Item 9 NOT MET (2 test defects, E3R3-N2; runner preflight E3R3-N1 fixed on the closeout branch): I accept it, or I require a full nightly re-run after both are fixed.
- [ ] X3 NOT MET (invite link reusable, E3R3-N3; Users screen invite sends no email, E4R3-N1): decision ____________
- [ ] X5 public exposure: EXTERNALLY_BLOCKED. I accept tunnel-only UAT, or I will open it myself.

**B. AI E4 rehearsal (from `e4r3/results.md`)**

- [ ] I have read the per-role results: 43 of 54 tasks completed, 7 failed, 4 blocked, 252/291 steps.
- [ ] AIT-T12-001, 008, 009, 010, 011 fixed on UAT; AIT-T12-003 STALE: accepted ____________
- [ ] Seed and harness follow-ups H1-H5: accept or fix ____________
- [ ] I have run, or had my testers run, the manual's tasks for each role myself.

**C. Delegated decisions (section 5)**

- [ ] I confirm every delegated decision in section 5, except: ____________

**D. Owner-only actions (all EXTERNALLY_BLOCKED today)**

- [ ] Real Razorpay sandbox keys set and X1 re-run against Razorpay, or payments excluded from this UAT.
- [ ] Real MSG91 keys set and X2 re-run, or SMS excluded. `UATENV_PORTAL_PARENT_PHONE` points at my own handset first.
- [ ] Real AWS SES credentials set and X3 re-run, or email excluded.
- [ ] Real FCM credentials set and X4 re-run, or push excluded.
- [ ] Security group, public DNS and public TLS certificate decided and done, or tunnel-only accepted.
- [ ] Production AWS values provided through the secret store (names only in the repo).

**E. Signature**

- [ ] Accepted limitations listed, with who accepted each: ____________
- [ ] Owner name: ____________ Date: ____________ Decision (accept / accept with conditions / reject): ____________
- [ ] Row E4 of `docs/testing/uat/UAT_RELEASE_PLAN.md` updated through a reviewed PR.
