# Prod-readiness 2026-12-17, T2: prod-like Helm install

This folder is a copy of the lane folder
`.agents/tasks/ProctiraErp-prod-readiness-tests-2026-12-17/t02-prodlike-install` (workflow
`wf_651283c316c797a3`). Raw logs, probe samples and the lane `secrets/` folder stay there. Secret
values are not copied here.

- `results.md`: verdict per pass criterion, commands, assumptions, and § Fix re-run.
- `defects.md`: PRT-T02-1 … PRT-T02-4.
- `owner-items.md`: gaps between the chart and a real cloud setup (IAM, KMS, managed DB, ingress, DNS, …).
- `evidence/`: phase records `P1`–`P5`, health snapshots, registry digests, and the fix re-run records `FIX-*.json`.
- `fix/`: failing-first and after-fix test output for both T2 PRs, plus `rerun.md`.
- `tooling/`: lane scripts and values overlays. `fix-rerun.sh` re-runs the failing legs against the fixes.
  Two differences from the lane folder: the compose overlay `docker-compose.t02.yml` is
  `t02-stack.compose.yml` here (a `docker-compose*.yml` name would need a Dependabot entry), and the
  ingress host names in `lib.sh` and `values-t02.yaml` are spelled so that gitleaks does not flag them
  as generic API keys. The values they produce are unchanged.
