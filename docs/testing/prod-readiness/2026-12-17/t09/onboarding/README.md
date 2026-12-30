# T9 tenant onboarding: fix evidence (PRT-T09-1, -2, -3, -4, -10)

Lane evidence from the production-readiness test program (workflow wf_651283c316c797a3).
The T9 RUN step could not onboard a school on a fresh install through the product: a platform
operator got 401 on every tenant write and the console's create form got 501 (PRT-T09-1); a
failed provisioning left an orphan `provisioning` tenant (PRT-T09-2); the provisioned admins
could not sign in because their email was unverified (PRT-T09-3) and, once verified, had no
role (PRT-T09-4); and a sign-in for an unknown tenant answered 503 (PRT-T09-10).
Full lane notes: `.agents/tasks/ProctiraErp-prod-readiness-tests-2026-12-17/t09-multitenant-import/`.

| File                            | Content                                                                                                                                                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `failing-first-gateway.txt`     | Gateway tests against origin/main source: the platform operator's create + suspend case and the 400-without-admin case fail                                                                            |
| `failing-first-provisioner.txt` | Provisioner tests against origin/main source: `emailVerified`, the `admin` role mapping and the clean-up on a failed mapping fail                                                                      |
| `failing-first-console.txt`     | Admin-console server action tests against origin/main source: the first admin is not sent, a short temporary password is not refused                                                                   |
| `failing-first-live.txt`        | Live suites on the func postgres against origin/main source: the rollback hits `control_plane_documents_tenant_fk`; unknown and reserved tenants raise store errors instead of `KeycloakIdentityError` |
| `fixed-live.txt`                | The tenant and auth live suites on this branch: 56/56 pass                                                                                                                                             |
| `rerun-summary.json`            | The onboarding leg re-run on the func release (see below)                                                                                                                                              |
| `onboard-rerun.mjs.txt`         | The script that produced it                                                                                                                                                                            |

## Re-run on the func release

The func gateway ran an image built from this branch merged with the two other T9 fix
branches (`prt1217/api-gateway:t09fix-68f30c310ac5`), deployed with the captured production
Helm argv with only the image changed, then rolled back to the W2 image. Decision PRT-T09-D14.

| Check                                                                                                                   | Result                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Platform operator (tenant claim `platform`, realm role `platform_admin`) creates 50 schools with `POST /api/v1/tenants` | 50/50 HTTP 201 `active`; p50 994 ms, p95 1,987 ms; 50/50 with roles and settings seeded; no `x-audit-status` header on any response             |
| A provisioning that fails (admin email taken by another tenant)                                                         | 422, then no tenants row and no tenant document; the same slug is created on retry (201)                                                        |
| Suspend and reactivate through the console routes                                                                       | 200 `suspended`, 200 `active`                                                                                                                   |
| Each first admin signs in as provisioned (browser code flow, required password change)                                  | 50/50 signed in, 50/50 token `tenant_id` is their own, 50/50 hold realm role `admin`                                                            |
| What the admins see                                                                                                     | tenant-admin routes 200 for 50/50; `/tenant-lifecycle` and `/tenants` 403 for 50/50; 0 responses carry another tenant's id, slug or admin email |
| Sign-in for a tenant id with no tenants row, and for the reserved audit tenant                                          | 401 `IDENTITY_LINK_REJECTED` (was 503 `IDENTITY_UNAVAILABLE`)                                                                                   |
| Audit of the platform writes                                                                                            | Mutation rows under the reserved platform audit tenant: 51 creates, 1 suspend, 1 reactivate; plus the D36 console rows                          |

Not changed here: `install_bootstrap_runs` stays empty, because the install plugin is still not
mounted on the gateway. Onboarding now runs through the admin console instead.
