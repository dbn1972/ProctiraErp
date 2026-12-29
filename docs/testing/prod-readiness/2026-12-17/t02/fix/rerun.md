# T2 fix re-run on kind `prt1217` (2026-12-29)

`tooling/fix-rerun.sh plat gwbuild gw restore` ran against the live T2 environment (ns `prt1217-t02`,
schema 375, N = `77728d4b`). Decision PRT-T02-D07.

| Leg                                                               | Before the fix (wave-1 RUN)                                                                                                 | After the fix                                                                                                     | Evidence                                                    |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Platform release, production argv, no workarounds (PRT-T02-1, -2) | `helm upgrade --atomic` timed out after 600 s and uninstalled the release; etl-worker and exam-document-worker crash-looped | rc 0 in 41.5 s; 4 worker pods Ready, 0 restarts; ExternalSecret Ready with `JWT_SECRET` and `JWT_SECRET_PREVIOUS` | `../evidence/FIX-plat.json`                                 |
| etl-worker scrape (PRT-T02-4)                                     | no target                                                                                                                   | `up{service="etl-worker"}` = 1 on both pods; bearer from `proctira-metrics`                                       | `../evidence/FIX-plat.json`                                 |
| Gateway `/metrics` (PRT-T02-3), image N + `b0916ea62`             | 500 / 500 / 500 (right bearer / wrong bearer / none); 3 targets `up = 0`                                                    | 200 / 401 / 401; 3 targets `up = 1`; health snapshot `green = true`                                               | `../evidence/FIX-gw.json`, `../evidence/health-fix-gw.json` |
| Restore to N                                                      | n/a                                                                                                                         | gateway rev 7 = rollback to 5, platform rev 6 = rollback to 4; N digests                                          | `../evidence/FIX-restore.json`                              |

Not covered: NetworkPolicy enforcement, because kindnet does not enforce it, so the new scrape rule was checked by
render only. exam-document-worker serves no `/metrics`, so it is not scraped.
