#!/usr/bin/env bash
# =============================================================================
# W1-OPS-04 — Production backup encrypt / offsite / immutability gate
# =============================================================================
# Fails when Helm production profiles omit encryption-at-rest, a documented
# offsite s3:// target, Object Lock floors, or when the CronJob template loses
# fail-closed production asserts. Does not prove a live vault upload.
#
# PRC-L383: also renders the platform chart (helm template, read-only) twice —
# values-production.yaml alone and the exact deploy.yml invocation
# (deploy-platform-helm.sh template) — and asserts the rendered pg-backup
# CronJob env: BACKUP_ENCRYPT=1, recipient / S3 keys / DATABASE_URL from
# non-optional secretKeyRefs, BACKUP_REQUIRE_OFFSITE=1 with an s3:// URI, an
# Object Lock mode and a >= 35-day retain, and no BACKUP_ALLOW_PLAINTEXT.
#
# Usage (repo root):
#   ./tools/scripts/check-backup-prod-gate.sh
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

die() {
  echo "check-backup-prod-gate: $*" >&2
  exit 1
}

PLATFORM_PROD=infrastructure/helm/proctira-platform/values-production.yaml
PLATFORM_BASE=infrastructure/helm/proctira-platform/values.yaml
CRONJOB=infrastructure/helm/proctira-platform/templates/dr/backup-cronjob.yaml
CRYPTO=tools/scripts/backup-crypto.sh
AUDIT=docs/audits/OPS_W1_OPS_04_COMPLETE.md
RUNBOOK=docs/BACKUP_RESTORE.md

for f in "$PLATFORM_PROD" "$PLATFORM_BASE" "$CRONJOB" "$CRYPTO" "$AUDIT" "$RUNBOOK"; do
  [[ -f "$f" ]] || die "missing required file: $f"
done

command -v python3 >/dev/null 2>&1 || die "python3 required"
command -v helm >/dev/null 2>&1 || die "helm required (rendered CronJob env check, PRC-L383)"
RENDER_DIR="$(mktemp -d)"
trap 'rm -rf "$RENDER_DIR"' EXIT
helm template proctira-platform infrastructure/helm/proctira-platform \
  --values "$PLATFORM_PROD" --set global.environment=production \
  >"${RENDER_DIR}/values-production.yaml" || die "helm template (values-production.yaml) failed"
ENVIRONMENT=production IMAGE_TAG=0000000-20260101000000 PLATFORM_EXISTING_SECRET=proctira-prod-secrets \
  REGISTRY=ghcr.io IMAGE_NAMESPACE=proctira-gate \
  bash tools/scripts/deploy-platform-helm.sh template >"${RENDER_DIR}/deploy-platform.yaml" \
  || die "deploy-platform-helm.sh template (production) failed"

python3 - "$ROOT" "${RENDER_DIR}/values-production.yaml" "${RENDER_DIR}/deploy-platform.yaml" <<'PY'
import re
import sys
from pathlib import Path
root = Path(sys.argv[1])
rendered_paths = [Path(p) for p in sys.argv[2:]]
errors: list[str] = []

try:
    import yaml
except ImportError:
    # Minimal nested loader for our simple values files (no anchors needed).
    yaml = None


def load_yaml(path: Path):
    text = path.read_text(encoding="utf-8")
    if yaml is not None:
        return yaml.safe_load(text) or {}
    # Extremely small fallback: only used if PyYAML missing — prefer fail.
    raise SystemExit("check-backup-prod-gate: PyYAML required (pip install pyyaml)")


prod = load_yaml(root / "infrastructure/helm/proctira-platform/values-production.yaml")
base = load_yaml(root / "infrastructure/helm/proctira-platform/values.yaml")

dr = (prod.get("dr") or {})
backup = (dr.get("backup") or {})
encrypt = (backup.get("encrypt") or {})
offsite = (backup.get("offsite") or {})
olock = (offsite.get("objectLock") or {})

if encrypt.get("enabled") is not True:
    errors.append("values-production.yaml: dr.backup.encrypt.enabled must be true")

if offsite.get("enabled") is not True:
    errors.append("values-production.yaml: dr.backup.offsite.enabled must be true")

uri = (offsite.get("uri") or "").strip()
if not uri.startswith("s3://") or len(uri) < len("s3://x/y"):
    errors.append(
        "values-production.yaml: dr.backup.offsite.uri must be a documented s3://bucket/prefix/"
    )

mode = str(olock.get("mode") or "").upper()
if mode not in ("GOVERNANCE", "COMPLIANCE"):
    errors.append(
        "values-production.yaml: dr.backup.offsite.objectLock.mode must be GOVERNANCE or COMPLIANCE"
    )

base_backup = ((base.get("dr") or {}).get("backup") or {})
retention = int(backup.get("retentionDays") or base_backup.get("retentionDays") or 0)
retain_days = int(olock.get("retainDays") or 0)
if retain_days < retention or retain_days < 1:
    errors.append(
        f"values-production.yaml: objectLock.retainDays ({retain_days}) must be >= retentionDays ({retention})"
    )

# PRC-M624 (DECISION_REGISTER ## 41): production backups retain for 35 days with
# an independent Object Lock retain-until floor of 35 days. The gate enforces
# both as a hard minimum; raising them is allowed, lowering below 35 fails.
PROD_RETENTION_FLOOR_DAYS = 35
if retention < PROD_RETENTION_FLOOR_DAYS:
    errors.append(
        f"values-production.yaml: dr.backup.retentionDays ({retention}) must be >= "
        f"{PROD_RETENTION_FLOOR_DAYS} (PRC-M624 35-day production retention floor)"
    )
if retain_days < PROD_RETENTION_FLOOR_DAYS:
    errors.append(
        f"values-production.yaml: objectLock.retainDays ({retain_days}) must be >= "
        f"{PROD_RETENTION_FLOOR_DAYS} (PRC-M624 35-day Object Lock retention floor)"
    )

cron = (root / "infrastructure/helm/proctira-platform/templates/dr/backup-cronjob.yaml").read_text(
    encoding="utf-8"
)
for needle in (
    "W1-OPS-04",
    'fail "W1-OPS-04: production backups require dr.backup.encrypt.enabled=true',
    'fail "W1-OPS-04: production backups require dr.backup.offsite.enabled=true',
    "BACKUP_REQUIRE_OFFSITE",
    "BACKUP_S3_OBJECT_LOCK_MODE",
):
    if needle not in cron:
        errors.append(f"backup-cronjob.yaml missing fail-closed marker: {needle}")

# PRC-M596: AWS creds must always be wired via secretKeyRef (not gated on the
# plaintext values.secrets.s3AccessKey/s3SecretKey fields, which are empty in
# every values-*.yaml when existingSecret is used) and must be required
# (optional: true only outside production) so a missing key in
# existingSecret fails the Job at pod-start rather than running pg-backup.sh
# without offsite credentials.
if "key: S3_ACCESS_KEY" not in cron or "key: S3_SECRET_KEY" not in cron:
    errors.append(
        "backup-cronjob.yaml must source AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY via "
        "secretKeyRef (PRC-M596)"
    )
if re.search(r'\.Values\.secrets\.s3AccessKey\s*\}\}\s*\n\s*-\s*name:\s*AWS_ACCESS_KEY_ID', cron):
    errors.append(
        "backup-cronjob.yaml must not gate AWS_ACCESS_KEY_ID on the plaintext "
        "secrets.s3AccessKey value field (PRC-M596)"
    )
if not re.search(r'ne\s+\.Values\.global\.environment\s+"production"[\s\S]{0,40}optional:\s*true', cron):
    errors.append(
        "backup-cronjob.yaml must only mark the AWS secretKeyRef optional outside "
        "production (PRC-M596)"
    )

# PRC-L383: rendered pg-backup CronJob env, not only string presence in templates.
def backup_env(path: Path):
    docs = [d for d in yaml.safe_load_all(path.read_text(encoding="utf-8")) if d]
    jobs = [
        d for d in docs
        if d.get("kind") == "CronJob" and str(d.get("metadata", {}).get("name", "")).endswith("-pg-backup")
    ]
    if len(jobs) != 1:
        return None
    containers = jobs[0]["spec"]["jobTemplate"]["spec"]["template"]["spec"]["containers"]
    return {e["name"]: e for e in (containers[0].get("env") or [])}
def from_secret(env, name):
    ref = ((env.get(name) or {}).get("valueFrom") or {}).get("secretKeyRef") or {}
    return bool(ref.get("key")) and ref.get("optional") is not True
for path in rendered_paths:
    label = f"rendered {path.name}"
    env = backup_env(path)
    if env is None:
        errors.append(f"{label}: expected exactly one *-pg-backup CronJob")
        continue
    value = lambda n: str((env.get(n) or {}).get("value", ""))
    if value("BACKUP_ENCRYPT") not in ("1", "true"):
        errors.append(f"{label}: BACKUP_ENCRYPT must be 1")
    for name in ("BACKUP_AGE_RECIPIENT", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "DATABASE_URL"):
        if not from_secret(env, name):
            errors.append(f"{label}: {name} must come from a non-optional secretKeyRef")
    if value("BACKUP_REQUIRE_OFFSITE") not in ("1", "true"):
        errors.append(f"{label}: BACKUP_REQUIRE_OFFSITE must be 1")
    if not value("BACKUP_OFFSITE_URI").startswith("s3://"):
        errors.append(f"{label}: BACKUP_OFFSITE_URI must be an s3:// URI")
    if value("BACKUP_S3_OBJECT_LOCK_MODE").upper() not in ("GOVERNANCE", "COMPLIANCE"):
        errors.append(f"{label}: BACKUP_S3_OBJECT_LOCK_MODE must be GOVERNANCE or COMPLIANCE")
    try:
        lock_days = int(value("BACKUP_S3_OBJECT_LOCK_RETAIN_DAYS") or 0)
    except ValueError:
        lock_days = 0
    if lock_days < PROD_RETENTION_FLOOR_DAYS:
        errors.append(f"{label}: BACKUP_S3_OBJECT_LOCK_RETAIN_DAYS ({lock_days}) must be >= {PROD_RETENTION_FLOOR_DAYS}")
    if "BACKUP_ALLOW_PLAINTEXT" in env:
        errors.append(f"{label}: BACKUP_ALLOW_PLAINTEXT must not be rendered in production")
crypto = (root / "tools/scripts/backup-crypto.sh").read_text(encoding="utf-8")
for needle in (
    "BACKUP_REQUIRE_OFFSITE",
    "put-object-retention",
    "refusing offsite upload of unencrypted",
):
    if needle not in crypto:
        errors.append(f"backup-crypto.sh missing control: {needle}")

runbook = (root / "docs/BACKUP_RESTORE.md").read_text(encoding="utf-8")
if "W1-OPS-04" not in runbook or "objectLock" not in runbook:
    errors.append("docs/BACKUP_RESTORE.md must document W1-OPS-04 encrypt/offsite/objectLock")

audit = (root / "docs/audits/OPS_W1_OPS_04_COMPLETE.md").read_text(encoding="utf-8")
if "W1-OPS-04" not in audit or "residual" not in audit.lower():
    errors.append("OPS_W1_OPS_04_COMPLETE.md must exist with honest residuals")

if errors:
    for e in errors:
        print(f"check-backup-prod-gate: {e}", file=sys.stderr)
    sys.exit(1)

print("check-backup-prod-gate: PASS (prod encrypt+offsite+objectLock + fail-closed markers + rendered CronJob env)")
PY
