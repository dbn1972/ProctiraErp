# T3 owner items

1. **Confirm PRT-A01** (largest expected tenant 25,000 students; rehearsal volume 2 × 25,000 = 50,000 students,
   9.0 M attendance rows). If a larger single tenant is expected, 369-style preflights grow with the square of the
   tenant's timetable size (`results.md`, projection).
2. **Upgrade path across 369 on populated data.** Decide whether any production database will be loaded at a pre-369
   schema and upgraded (for example a legacy data migration into an old release). If yes, schedule that upgrade in a
   maintenance window of at least the measured lock (≈ 44 s here, ≈ 220 s projected at 5×) or pause timetable traffic
   (PRT-T03-1). If production always starts at ≥ 369, no action.
3. **Production DB sizing is unmeasured.** The rehearsal ran on one Postgres capped at 0.85 CPU and 2.5 GiB. Every
   migration fit the 15-minute window with large margin (worst 44 s), but production timings on the managed database are
   not proven here.
4. **WAL and storage headroom for bulk loads.** Seeding 12.8 M rows produced > 4 GB of WAL with `max_wal_size=4GB`.
   Size managed-DB storage and the WAL archive (T4 PITR) for bulk onboarding/imports, not only steady state.
