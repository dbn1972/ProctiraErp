# t01 permission matrix

Every role × every gateway API route and every `apps/web` page, checked against four sources that are not assumed to agree:

| Source                    | Where it comes from                                                                                                                                                                                                                                               | Module                                                               |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Gateway RBAC model (code) | `createGatewayRbacRegistry`, `resourceForApiPath`, `evaluateExactMutatingAuthzGate`, platform areas, public-registration and SCIM rules, replayed in the order of the `onRequest` RBAC hook in `apps/api-gateway/src/app.ts`                                      | `expected/gateway-model.ts`                                          |
| Web guard model (code)    | middleware (`PUBLIC_PATHS`, `portalRoleRedirect`, platform-operator refusal), then every `if (!guard(...))` and `<RequireRoutePermission>` in the page's layout chain and page, evaluated with the real guard functions in a Node child process (`@/` alias hook) | `expected/web-guard-model.ts`, `web-guards.ts`, `web-guards-eval.ts` |
| Gateway (observed)        | live responses; a 403 is split into RBAC-hook deny (fixed messages), earlier-hook deny (named code) and package deny                                                                                                                                              | `api-matrix.ts`, `classify.ts`                                       |
| Web (observed)            | live pages fetched with the session cookies and `redirect: 'manual'`: open, Access denied, login, portal redirect, error, not found                                                                                                                               | `web-matrix.ts`, `classify.ts`                                       |
| Manual                    | Appendix B of the user manual: the 13-column table and "Other roles"                                                                                                                                                                                              | `expected/manual-role-matrix.json`, `expected/module-routes.json`    |

Principals (`principals.ts`): every role of `listCatalogueRoles()` (48) in tenant S with all S institutions; the UAT role users that are not just "that role in S" (`uat-b-tenant-admin`, `uat-b-teacher` in tenant A, `uat-platform-operator` with the platform tenant and the admin console's headers); and a second reads-only pass of every staff role with an empty institutions claim. The 14 UAT users in S are aliases of their catalogue role.

## Cases

| Case id                                        | Passes when                                                                                                                                                                                                                         |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api:<principal>:<METHOD> <path>`              | the observed response agrees with the gateway model (an RBAC-hook deny exactly when the model denies). 401s, earlier-hook 403s, 429s and timeouts are skips with a reason. The platform operator's 401 on a `platform` route fails. |
| `web:<principal>:<route>`                      | the observed page agrees with the guard model (`open-or-denied` when a guard is only used to pick content). Error and not-found pages are skips, listed as `web-error` rows.                                                        |
| `registry:<role>:<resource>:list-implies-read` | a `list` grant comes with `read` (the gateway maps every GET to `read`).                                                                                                                                                            |
| `manual-role:<role>`                           | every role the manual names is in the catalogue.                                                                                                                                                                                    |
| `manual-web:<role>:<module>`                   | every read screen of the module opens, is denied or redirects as the manual cell says (Y/R open, – denied, →P/→S portal).                                                                                                           |
| `manual-api:<role>:<module>`                   | staff roles only: the module's API reads are served (Y/R) or refused (–).                                                                                                                                                           |
| `screen-data:<role>:<module>`                  | a screen that opens is not backed only by refused API reads.                                                                                                                                                                        |
| `manual-write:<role>:<module>`                 | Y means the gateway lets the role write at least one route of the module's RBAC resources; R means none.                                                                                                                            |

Writes use a non-existent id for every path param and an empty `{}` body, so allowed calls end in 400/404/422 and change nothing; they run after the web phase. Reads use seeded ids from the fixture manifest.

Outputs in `AITEST_OUT_DIR`: `results.json`/`results.md` (counts, coverage), `findings.csv` (one finding per kind × direction × module group), `mismatches.csv` (every disagreement, including the informational `registry-allows-package-denies` rows), `expected-matrix.json` (the expected rows of all three code/manual layers with counts), `observations.json` (every observed status), `proposed-pending-fixes.json`.

## Run

```bash
~/bin/server-guard.sh
pnpm --filter @proctira/aitest aitest run t01-permission-matrix --out "$P/t01-permission-matrix/run"
# stack: core profile + web, ports 34000-34049 (gateway 34010, web 34020); about 6 minutes after the stack is up
# focused: AITEST_T01_ROLES=teacher,nurse AITEST_T01_ROUTES='^/(api/v1/)?fees' ... aitest run ...
pnpm --filter @proctira/aitest test -- src/tracks/t01-permission-matrix   # unit tests (PR CI)
```

Scheduled weekly in `aitest-scheduled.yml` (`suite.json`; about 70 k requests and a web build is too long for nightly). The suite sets `RATE_LIMIT_MAX_REQUESTS=1000000` on its own gateway.

Regenerate the manual matrix after a manual revision (the JSON records the path and sha256):

```bash
pnpm --filter @proctira/aitest exec tsx src/tracks/t01-permission-matrix/expected/extract-manual-matrix.ts \
  --manual /home/ec2-user/ProctiraErp/.agents/tasks/ProctiraErp-user-manual-2026-11-26/manual.md
```

Print the expected matrix counts per layer against a running gateway:

```bash
pnpm --filter @proctira/aitest exec tsx src/tracks/t01-permission-matrix/expected/build-expected.ts --gateway http://127.0.0.1:34010
```

## Pending fixes

`pending-fixes.json` lists today's failing cases with their finding id, so they report `pending-fix` and the weekly job stays green. After a fix (code or manual) merges, apply `patches/<finding id>.patch` from the program folder; a case that passes while still listed reports `fixed-pending-restore`. Finding ids are assigned in a stable order (severity, then kind/direction/module), so a new mismatch can shift later ids: regenerate `pending-fixes.json` from the run's `proposed-pending-fixes.json` and the findings register together.

## Limits

- The page model knows the guard functions listed in `KNOWN_GUARDS`; a new guard function is invisible until it is added there (the page then shows as `open` and a deny is reported as `web-denies-guard-opens`).
- A plugin that reuses an RBAC-hook message is read as an RBAC deny (the platform console's `GET /api/v1/health/system`).
- `INSTITUTION_OUT_OF_SCOPE` on writes to `/institutions/:id` with the missing id hides the RBAC decision there (skips).
- The manual's Y/R difference is checked at the gateway layer only; a package's answer to `{}` is not authorization proof.
- Portal roles reading staff APIs are scoped to their own records by the packages; that scope is t02/t10's subject, not compared with the manual here.
