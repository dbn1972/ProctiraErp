#!/usr/bin/env bash
# W1-OPS-04 — encrypt / decrypt / offsite sync helpers for pg-backup.sh &
# pg-restore.sh. Never commit real keys; operators supply env vars / secrets.
set -euo pipefail

# PRC-L383: backup artifacts (plaintext or ciphertext) and decrypted restore
# copies must never be world/group readable. Restrict file creation to the
# owner for every file this library produces.
umask 077

# Encrypt a plaintext dump when BACKUP_AGE_RECIPIENT, BACKUP_GPG_RECIPIENT, or
# BACKUP_ENCRYPT=1 is set. Removes the plaintext file on success.
# Prints the path of the artifact to keep (encrypted or original).
backup_encrypt_if_configured() {
  local plain="${1:?plain dump path required}"

  if [[ -n "${BACKUP_AGE_RECIPIENT:-}" ]]; then
    command -v age >/dev/null 2>&1 || {
      echo "ERROR: age is required when BACKUP_AGE_RECIPIENT is set" >&2
      exit 1
    }
    local encrypted="${plain}.age"
    echo "==> age encrypt → ${encrypted}" >&2
    age -e -r "$BACKUP_AGE_RECIPIENT" -o "$encrypted" "$plain"
    rm -f "$plain"
    echo "$encrypted"
    return 0
  fi

  if [[ -n "${BACKUP_GPG_RECIPIENT:-}" ]]; then
    command -v gpg >/dev/null 2>&1 || {
      echo "ERROR: gpg is required when BACKUP_GPG_RECIPIENT is set" >&2
      exit 1
    }
    local encrypted="${plain}.gpg"
    echo "==> gpg encrypt → ${encrypted}" >&2
    gpg --batch --yes --trust-model always \
      --encrypt -r "$BACKUP_GPG_RECIPIENT" -o "$encrypted" "$plain"
    rm -f "$plain"
    echo "$encrypted"
    return 0
  fi

  if [[ "${BACKUP_ENCRYPT:-}" == "1" || "${BACKUP_ENCRYPT:-}" == "true" ]]; then
    echo "ERROR: BACKUP_ENCRYPT is set but neither BACKUP_AGE_RECIPIENT nor BACKUP_GPG_RECIPIENT is configured" >&2
    exit 1
  fi

  # PRC-L383: plaintext dumps are opt-in, never the silent default.
  if [[ "${BACKUP_ALLOW_PLAINTEXT:-}" != "1" ]]; then
    rm -f "$plain"
    echo "ERROR: no BACKUP_AGE_RECIPIENT/BACKUP_GPG_RECIPIENT configured; refusing to keep an unencrypted dump (set BACKUP_ALLOW_PLAINTEXT=1 for local/drill use)" >&2
    exit 1
  fi
  echo "WARNING: BACKUP_ALLOW_PLAINTEXT=1 — keeping an unencrypted dump: ${plain}" >&2
  echo "$plain"
}

# PRC-L383: refuse before pg_dump runs when the dump could not be encrypted,
# so a misconfigured job never writes plaintext child data first. An empty or
# whitespace-only recipient counts as missing; a set recipient must be one that
# age (or the gpg keyring) accepts, which rejects placeholders such as
# "CHANGE_ME" or a truncated key.
backup_encryption_preflight() {
  local age_r="${BACKUP_AGE_RECIPIENT:-}" gpg_r="${BACKUP_GPG_RECIPIENT:-}"
  age_r="${age_r//[[:space:]]/}"
  if [[ -n "$age_r" ]]; then
    command -v age >/dev/null 2>&1 || {
      echo "ERROR: age is required when BACKUP_AGE_RECIPIENT is set" >&2
      exit 1
    }
    if ! printf '' | age -e -r "$BACKUP_AGE_RECIPIENT" >/dev/null 2>&1; then
      echo "ERROR: BACKUP_AGE_RECIPIENT is not a valid age recipient (empty, placeholder or malformed); refusing to dump" >&2
      exit 1
    fi
  elif [[ -n "${gpg_r//[[:space:]]/}" ]]; then
    command -v gpg >/dev/null 2>&1 || {
      echo "ERROR: gpg is required when BACKUP_GPG_RECIPIENT is set" >&2
      exit 1
    }
    if ! gpg --batch --list-keys -- "$gpg_r" >/dev/null 2>&1; then
      echo "ERROR: BACKUP_GPG_RECIPIENT has no key in the gpg keyring; refusing to dump" >&2
      exit 1
    fi
  elif [[ "${BACKUP_ENCRYPT:-}" == "1" || "${BACKUP_ENCRYPT:-}" == "true" ]]; then
    echo "ERROR: BACKUP_ENCRYPT is set but BACKUP_AGE_RECIPIENT / BACKUP_GPG_RECIPIENT is empty or unset; refusing to dump" >&2
    exit 1
  elif [[ "${BACKUP_ALLOW_PLAINTEXT:-}" != "1" ]]; then
    echo "ERROR: no BACKUP_AGE_RECIPIENT/BACKUP_GPG_RECIPIENT configured; refusing to dump unencrypted (set BACKUP_ALLOW_PLAINTEXT=1 for local/drill use)" >&2
    exit 1
  fi
}

# PRC-L383: write the plaintext pg_dump archive of an artifact to stdout.
# Encrypted artifacts are decrypted into the pipe, never into a file, so a
# killed restore (SIGKILL included) leaves no decrypted copy behind.
backup_stream_plaintext() {
  local artifact="${1:?artifact path required}"

  case "$artifact" in
    *.age)
      command -v age >/dev/null 2>&1 || {
        echo "ERROR: age is required to decrypt ${artifact}" >&2
        return 1
      }
      if [[ -n "${BACKUP_AGE_IDENTITY_FILE:-}" ]]; then
        age -d -i "$BACKUP_AGE_IDENTITY_FILE" "$artifact"
      elif [[ -n "${BACKUP_AGE_IDENTITY:-}" ]]; then
        printf '%s\n' "$BACKUP_AGE_IDENTITY" | age -d -i /dev/stdin "$artifact"
      else
        age -d "$artifact"
      fi
      ;;
    *.gpg)
      command -v gpg >/dev/null 2>&1 || {
        echo "ERROR: gpg is required to decrypt ${artifact}" >&2
        return 1
      }
      gpg --batch --quiet --decrypt "$artifact"
      ;;
    *)
      cat "$artifact"
      ;;
  esac
}

# PRC-M624 — resolve the effective Object Lock mode from a GOVERNANCE->COMPLIANCE
# anchor date (DECISION_REGISTER ## 41: GOVERNANCE for the first 30 days, then
# COMPLIANCE). When BACKUP_S3_OBJECT_LOCK_GOVERNANCE_UNTIL is set, exports
# BACKUP_S3_OBJECT_LOCK_MODE=GOVERNANCE while today's UTC date is before it and
# COMPLIANCE on/after it; a malformed anchor fails closed. When the anchor is
# unset, any explicit BACKUP_S3_OBJECT_LOCK_MODE is left unchanged.
resolve_object_lock_mode() {
  local until="${BACKUP_S3_OBJECT_LOCK_GOVERNANCE_UNTIL:-}"
  [[ -z "$until" ]] && return 0
  if ! [[ "$until" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
    echo "ERROR: BACKUP_S3_OBJECT_LOCK_GOVERNANCE_UNTIL must be a UTC date YYYY-MM-DD (got '${until}')" >&2
    exit 1
  fi
  local until_epoch now_epoch
  until_epoch="$(date -u -d "${until}T00:00:00Z" +%s 2>/dev/null \
    || date -u -j -f '%Y-%m-%dT%H:%M:%SZ' "${until}T00:00:00Z" +%s 2>/dev/null || true)"
  if [[ -z "$until_epoch" ]]; then
    echo "ERROR: BACKUP_S3_OBJECT_LOCK_GOVERNANCE_UNTIL is not a valid date: '${until}'" >&2
    exit 1
  fi
  now_epoch="$(date -u +%s)"
  if (( now_epoch < until_epoch )); then
    export BACKUP_S3_OBJECT_LOCK_MODE="GOVERNANCE"
  else
    export BACKUP_S3_OBJECT_LOCK_MODE="COMPLIANCE"
  fi
  echo "==> object-lock mode ${BACKUP_S3_OBJECT_LOCK_MODE} (governance-until ${until})" >&2
}
# Push an encrypted artifact to offsite storage when BACKUP_OFFSITE_URI is set
# (or refuse when BACKUP_REQUIRE_OFFSITE=1). Supports s3:// via aws-cli with
# optional SSE + Object Lock (BACKUP_S3_OBJECT_LOCK_MODE / _RETAIN_DAYS).
# Offsite objects are NOT pruned by pg-backup.sh PVC retention (independent).
backup_offsite_sync() {
  local file="${1:?file to sync required}"
  local uri="${BACKUP_OFFSITE_URI:-}"
  local require="${BACKUP_REQUIRE_OFFSITE:-}"

  if [[ -z "$uri" ]]; then
    if [[ "$require" == "1" || "$require" == "true" ]]; then
      echo "ERROR: BACKUP_REQUIRE_OFFSITE is set but BACKUP_OFFSITE_URI is empty (W1-OPS-04 fail-closed)" >&2
      exit 1
    fi
    return 0
  fi

  # Prefer uploading ciphertext; plaintext offsite is refuse when encrypt required.
  if [[ "${BACKUP_ENCRYPT:-}" == "1" || "${BACKUP_ENCRYPT:-}" == "true" ]]; then
    case "$file" in
      *.age | *.gpg) ;;
      *)
        echo "ERROR: refusing offsite upload of unencrypted artifact while BACKUP_ENCRYPT=1: ${file}" >&2
        exit 1
        ;;
    esac
  fi

  local dest="${uri%/}/$(basename "$file")"
  echo "==> offsite sync → ${dest}" >&2

  case "$dest" in
    s3://*)
      command -v aws >/dev/null 2>&1 || {
        echo "ERROR: aws CLI is required for s3:// BACKUP_OFFSITE_URI" >&2
        exit 1
      }
      # `aws s3 cp` spells SSE --sse / --sse-kms-key-id; the s3api spelling
      # --server-side-encryption is rejected ("Unknown options"), which failed
      # every production offsite upload (prod-readiness rehearsal R2).
      local -a sse_args=()
      if [[ -n "${BACKUP_S3_SSE:-}" ]]; then
        sse_args=(--sse "$BACKUP_S3_SSE")
        if [[ "${BACKUP_S3_SSE}" == "aws:kms" && -n "${BACKUP_S3_SSE_KMS_KEY_ID:-}" ]]; then
          sse_args+=(--sse-kms-key-id "$BACKUP_S3_SSE_KMS_KEY_ID")
        fi
      fi
      local lock_mode="${BACKUP_S3_OBJECT_LOCK_MODE:-}"
      local lock_days="${BACKUP_S3_OBJECT_LOCK_RETAIN_DAYS:-0}"
      if [[ -n "$lock_mode" ]]; then
        lock_mode="$(printf '%s' "$lock_mode" | tr '[:lower:]' '[:upper:]')"
        case "$lock_mode" in
          GOVERNANCE | COMPLIANCE) ;;
          *)
            echo "ERROR: BACKUP_S3_OBJECT_LOCK_MODE must be GOVERNANCE or COMPLIANCE (got ${lock_mode})" >&2
            exit 1
            ;;
        esac
        if ! [[ "$lock_days" =~ ^[0-9]+$ ]] || (( lock_days < 1 )); then
          echo "ERROR: BACKUP_S3_OBJECT_LOCK_RETAIN_DAYS must be >= 1 when Object Lock is enabled" >&2
          exit 1
        fi
        local until
        until="$(date -u -d "+${lock_days} days" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null \
          || date -u -v+"${lock_days}"d +%Y-%m-%dT%H:%M:%SZ)"
        echo "==> object-lock ${lock_mode} until ${until}" >&2
      fi
      if [[ -z "$lock_mode" ]]; then
        # ${arr[@]+...} keeps empty arrays safe under `set -u` on bash < 4.4.
        aws s3 cp "$file" "$dest" ${sse_args[@]+"${sse_args[@]}"}
      else
        local path="${dest#s3://}"
        local bucket="${path%%/*}" key="${path#*/}" got size
        local max="${BACKUP_S3_PUT_OBJECT_MAX_BYTES:-5368709120}"
        if ! [[ "$max" =~ ^[0-9]+$ ]]; then
          echo "ERROR: BACKUP_S3_PUT_OBJECT_MAX_BYTES must be a byte count" >&2
          exit 1
        fi
        size="$(wc -c <"$file" | tr -d ' ')"
        if (( size <= max )); then
          # One s3api put-object call uploads AND locks the object, so it is
          # never stored without retention (PutObject is single-part, <= 5 GiB).
          # s3api spells SSE --server-side-encryption / --ssekms-key-id. S3
          # requires a checksum on PutObject with Object Lock parameters.
          local -a put_sse=()
          if [[ -n "${BACKUP_S3_SSE:-}" ]]; then
            put_sse=(--server-side-encryption "$BACKUP_S3_SSE")
            if [[ "${BACKUP_S3_SSE}" == "aws:kms" && -n "${BACKUP_S3_SSE_KMS_KEY_ID:-}" ]]; then
              put_sse+=(--ssekms-key-id "$BACKUP_S3_SSE_KMS_KEY_ID")
            fi
          fi
          aws s3api put-object --bucket "$bucket" --key "$key" --body "$file" \
            --checksum-algorithm SHA256 \
            --object-lock-mode "$lock_mode" \
            --object-lock-retain-until-date "$until" \
            ${put_sse[@]+"${put_sse[@]}"} >/dev/null
        else
          # Larger than one PutObject: multipart `s3 cp` has no Object Lock
          # options, so retention is set in a second call (needs
          # s3:PutObjectRetention). The bucket's default retention
          # (docs/operations/backup-and-pitr-policy.md) covers the gap.
          echo "WARN: ${size} bytes > ${max}; multipart upload, then put-object-retention" >&2
          aws s3 cp "$file" "$dest" ${sse_args[@]+"${sse_args[@]}"}
          aws s3api put-object-retention --bucket "$bucket" --key "$key" \
            --retention "Mode=${lock_mode},RetainUntilDate=${until}"
        fi
        # Read the retention back and fail closed unless the object carries
        # the requested mode.
        got="$(aws s3api get-object-retention --bucket "$bucket" --key "$key" \
          --query Retention.Mode --output text)"
        if [[ "$got" != "$lock_mode" ]]; then
          echo "ERROR: offsite object ${dest} has Object Lock mode '${got}', expected ${lock_mode} (W1-OPS-04 fail-closed)" >&2
          exit 1
        fi
        echo "==> object-lock verified: ${lock_mode} until ${until}" >&2
      fi
      ;;
    *)
      echo "ERROR: unsupported BACKUP_OFFSITE_URI scheme (use s3://bucket/prefix/): ${uri}" >&2
      exit 1
      ;;
  esac
}
