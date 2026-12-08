# t11 accessibility on all screens

Checks every screen the user manual lists (285: 254 page routes across the six Next apps, plus 31 mobile screens) against WCAG 2.2 AA in Chromium, signed in as the role the manual names for the screen. It also renders 15 key screens in every supported Indian language and in Arabic.

| File                           | What it does                                                                                                                                                                                                                                                                                                           |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `extract-screens.ts`           | Builds `screens.json` from the manual's screen assignment table (`inventory/assignment.csv` in the manual task folder, outside the repo): screen, module, chapter, the role the manual names, and how it was verified. Records the source path and sha256.                                                             |
| `screens.ts`                   | Screen plan. Joins `listWebRoutes()` with `screens.json`, maps manual role labels to session actors, and names the route params the fixture manifest cannot resolve: fixture tables, fixed values, and run-time API probes. Also lists the Indian-language screens and locales.                                        |
| `checks.ts`                    | Pure decision functions (unit-tested): Tab-walk analysis (trap, wrap, date-input segments), focus-order reversals, focus visibility, names/landmarks/h1 from the accessibility tree, reflow, clipping, off-screen controls, running animations, script character counts, glyph coverage, and page-load classification. |
| `probes.ts`                    | In-page JavaScript probes. They are plain strings because tsx-compiled functions carry helpers the page does not have.                                                                                                                                                                                                 |
| `fonts.ts`, `install-fonts.sh` | Font coverage per locale from `fc-list :lang=<l>`. `install-fonts.sh` installs pinned, sha256-checked Noto fonts (Devanagari, Tamil, Telugu, Bengali, Gujarati, Kannada, Naskh Arabic) into `~/.local/share/fonts/proctira-aitest`. It needs no sudo.                                                                  |
| `report.ts`                    | Rule metadata (WCAG criterion, severity, expected behaviour), findings grouped per app × check × rule, `a11y-by-route.csv`, and `proposed-pending-fixes.json`.                                                                                                                                                         |
| `a11y.aitest.ts`               | Suite entry: a node script that drives the Playwright library. Playwright's test loader cannot load the workspace TS package the foundation imports (see the t12 README).                                                                                                                                              |

## Checks (case ids `a11y:<app>:<route>:<check>:<rule>`)

| Check      | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | WCAG                              |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `load`     | Checks that the screen renders for the manual's role: no 5xx, no error page, no bounce to sign-in. If a screen denies the manual role, it is checked as the tenant admin instead, and the row records the denied role (access itself is t01's subject). A screen whose record is missing from the synthetic seed is skipped with the reason.                                                                                                                                                                                                              | precondition                      |
| `axe`      | `@axe-core/playwright` with tags `wcag2a wcag2aa wcag21a wcag21aa wcag22aa`. One case per rule that applies to the screen. This includes `color-contrast` and `target-size`.                                                                                                                                                                                                                                                                                                                                                                              | all axe-testable A/AA             |
| `names`    | Chrome's full accessibility tree (CDP `Accessibility.getFullAXTree`). Every button, link and form control has a name. Images have alt text. The screen has exactly one main landmark, a navigation landmark when signed in, and a level-1 heading.                                                                                                                                                                                                                                                                                                        | 4.1.2, 1.1.1, 1.3.1, 2.4.6        |
| `keyboard` | Tabs through the page (up to 250 stops) until focus leaves the page and wraps back. Checks: every visible tabbable element is reached (roving-tabindex widgets count through their active item); no loop outside a modal dialog; a visible focus change (outline, ring, border, colour; heuristic); focus order does not jump up a column or back along a row (heuristic); a skip link moves focus to its target; Enter opens the first `aria-haspopup="dialog"` trigger, focus moves into the dialog, Escape closes it and focus returns to the trigger. | 2.1.1, 2.1.2, 2.4.7, 2.4.3, 2.4.1 |
| `zoom`     | A 640×400 CSS px viewport at device scale 2, which equals 1280×800 at 200 % zoom. Checks: no horizontal document scroll; no control cut off outside the viewport; no button, link, label or heading text clipped by its box (heuristic).                                                                                                                                                                                                                                                                                                                  | 1.4.10, 1.4.4                     |
| `motion`   | Uses the same context with `reducedMotion: 'reduce'`. Checks: no Web Animation longer than 0.1 s still running after load; no auto-playing media and no carousel without a pause control.                                                                                                                                                                                                                                                                                                                                                                 | 2.3.3 (advisory), 2.2.2, 1.4.2    |
| `indic`    | Renders 15 screens × `hi mr ta te bn gu kn ar` (the `locale` cookie the web reads). Checks: `html lang` and `dir` are correct; the screen shows at least 20 characters of the script, so it is translated; sampled script text is drawn by a font that has the glyphs (CDP `CSS.getPlatformFontsForNode`, so no tofu boxes); no clipped text; in Arabic the side navigation sits on the right. `a11y:browser:/:indic:<l>:fonts` records the font each locale uses.                                                                                        | 3.1.1, 1.3.2, 1.4.4               |

Mobile screens (`a11y:mobile:*`) are skipped with the reason when the host has no Flutter toolchain or Android emulator. This host has no `/dev/kvm` and no Flutter. Covering them needs `apps/mobile` widget/semantics tests in a Flutter CI job. That is listed as a gap.

Drift between the manual and the route tree is reported by the suite, not the unit tests (which hold only lower bounds, because route changes land in PRs that do not run this package's tests). `plan:manual-screens-have-routes` fails when a manual screen has no page route. Page routes the manual does not list are still checked with the default actor, and their share is a coverage line. Both lists are in `screen-plan.json`.

Outputs in `AITEST_OUT_DIR`:

- `results.json` and `results.md`
- `findings.csv`
- `a11y-by-route.csv`: one row per screen, with the actor, URL, load result and failed rules per check
- `a11y-details.json`
- `screen-plan.json`: every screen with its actor, URL and unresolved params
- `fonts.json`
- `proposed-pending-fixes.json`

## Run

```bash
~/bin/server-guard.sh
bash tools/aitest/src/tracks/t11-accessibility/install-fonts.sh       # once per host (CI uses apt fonts-noto-core fonts-indic)
pnpm --filter @proctira/aitest aitest run t11-accessibility --out "$P/t11-accessibility/run"
# core profile + all six Next apps; ports 34500-34549 (gateway 34510, web 34520 ... install-wizard 34525)
# reuse a stack: --reuse-state-file <state.json> --keep-stack
# some screens: AITEST_T11_SCREENS='^web:/(students|fees)$'; skip languages: AITEST_T11_INDIC=0; AITEST_T11_WORKERS=2
pnpm --filter @proctira/aitest test -- src/tracks/t11-accessibility   # unit tests (PR CI)
```

The suite is scheduled weekly in `aitest-scheduled.yml` (`suite.json`). Six Next builds, 254 screens × two browser passes and 120 language renders take about 35 minutes of checks after a stack bring-up of 30-45 minutes. The nightly e2e shards already run the 155-route axe smoke (`apps/web/e2e/a11y-axe.spec.ts`) and are near their memory limit.

After a manual revision, regenerate the screen list:

```bash
pnpm --filter @proctira/aitest exec tsx src/tracks/t11-accessibility/extract-screens.ts \
  --assignment /home/ec2-user/ProctiraErp/.agents/tasks/ProctiraErp-user-manual-2026-11-26/inventory/assignment.csv --write
```

## Pending fixes

`pending-fixes.json` lists today's failing cases with their finding id. They report `pending-fix`, so the weekly job stays green. After a fix merges, apply `patches/<finding id>.patch` from the program folder. A listed case that passes reports `fixed-pending-restore`. Finding ids are assigned in a stable order (severity, check, rule, app), so a new failure can shift later ids. Regenerate `pending-fixes.json` from the run's `proposed-pending-fixes.json` together with the findings register.

## Limits

- axe cannot judge everything. Focus order, focus visibility and text clipping are heuristics. The report marks them, and their findings are candidates for a human check.
- The keyboard check opens only the first dialog trigger on a screen. Menus, comboboxes and data-grid keyboard models are covered only by axe and reachability.
- Screens are checked in their seeded, populated state (Sunrise). Empty, error and loading states are not walked.
- `admin-console:/plans/[id]` and `/themes/[id]` cannot be resolved while the gateway refuses platform-tenant tokens (AIT-T01-001). The list probe gets 401, so the screens are skipped with that reason.
- The contrast check is axe `color-contrast` on the light theme only. Dark mode and tenant themes are not covered.
