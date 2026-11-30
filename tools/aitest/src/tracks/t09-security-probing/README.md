# t09 security probing

Active security probes plus static scanners against a throwaway stack. Part of
the AI test program (see `tools/aitest/README.md` for the shared foundation and
safety rules). Probes only ever target `127.0.0.1:344xx`.

## What it checks

| Phase (`security.aitest.ts`)                  | Probe                                                                                                                                                                                    | Expected                                                                                       |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| JWT / session (`jwt.ts`)                      | alg=none, stripped/garbled signature, wrong secret, RS256→HS256 confusion, wrong iss/aud, expired, nbf future, missing/wrong tenant, forged roles, oversized claims, replay-after-logout | 4xx refusal, no handler access; logout revokes                                                 |
| Open redirect (`redirect.ts`)                 | `redirect`/`returnTo`/`next`/`redirect_uri` with off-origin and dangerous-scheme payloads on gateway auth routes and web login/logout/callback                                           | same-origin redirect or 400                                                                    |
| Injection (`injection.ts`)                    | SQL, time-based SQLi, NoSQL operators, header CRLF, SSTI, path traversal, oversized, unicode on query/body; CSV/formula sweep of export routes                                           | 4xx validation or safe handling; no 5xx, no sleep latency, no reflection, no live formula cell |
| Uploads (`uploads.ts`)                        | PDF/JS & PNG/HTML polyglots, oversize, `../` filename, MIME spoof, SVG script, gzip bomb on multipart routes                                                                             | reject or store under a server key; no crash, no traversal echo                                |
| CORS/CSRF/headers (`web-security.ts`)         | gateway + web security headers, disallowed-origin preflight, credentialed-origin reflection, session-cookie flags, (production) HSTS/Secure/`/docs` hidden                               | OWASP baseline; no cross-origin credential reflection                                          |
| Rate limit / lockout (`ratelimit.ts`, last)   | request burst past the limit, rotating `X-Forwarded-For`, repeated wrong-password grants                                                                                                 | 429 past the limit; XFF does not reset the key; login throttled/locked                         |
| Scanners (`scanners.ts`, separate node suite) | gitleaks secret scan, `pnpm audit --prod` via `audit-gate` policy                                                                                                                        | no committed secrets; no un-waived high/critical runtime CVEs                                  |

Secrets are reported by **file and rule only**, never the value.

## Run

```bash
~/bin/server-guard.sh
A="pnpm --filter @proctira/aitest aitest"
# Live probes (full stack + Keycloak + web, rate limit lowered to 100):
$A run t09-security-probing   --unit t09-security-probing --out <P>/t09-security-probing/run
# Static scanners (no stack):
$A run t09-security-scanners  --unit t09-security-probing --out <P>/t09-security-probing/scan
# Unit tests only (PR CI):
pnpm --filter @proctira/aitest test -- src/tracks/t09-security-probing
```

## Cadence

Both suites run **weekly** through `.github/workflows/aitest-scheduled.yml`
(matrix from `list-suites.mjs`). Reason: live probing is long and noisy; the
scanners mirror CI's weekly `security-scans.yml` into the program findings.

## Notes and deviations

- **One live entry, phase modules.** The foundation's `ResultsRecorder` /
  `FindingsWriter` each rewrite their file on `write()`, so all phases share one
  recorder and one findings writer via `security.aitest.ts` (same pattern as
  t02/t08). The track plan listed separate `*.aitest.ts` files; splitting them
  would clobber `results.json` / `findings.csv`.
- **Payload corpus in TypeScript**, not `payloads/*.txt`, so the unit tests
  type-check it and each payload has a stable id used in case ids.
- **Production-only header checks** (HSTS, Secure cookie, `/docs` hidden) are
  recorded as `skip` with a reason when the stack runs in development mode. A
  production-mode run (`nodeEnv: production`) exercises them; the foundation
  notes production mode is not yet verified live.
- **Rate limit** needs the gateway limit lowered; the suite sets
  `RATE_LIMIT_MAX_REQUESTS=100` through `stack.serviceEnv`. Run the rate-limit
  phase last (it can trip limits / lock the probing principal).

## Findings and patches

Findings go to `P/t09-security-probing/findings.csv` (ids `AIT-T09-NNN`). Each
failing-assertion case id is listed in `pending-fixes.json` with its finding id
and the unchanged failing assertion is saved as
`P/t09-security-probing/patches/<finding id>.patch`; committed tests assert only
correct behaviour (program plan D9).
