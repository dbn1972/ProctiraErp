#!/usr/bin/env bash
# T2: recreate MinIO with the raised cap, then P1 (attempt 3) and P2.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
bash -c 'source tooling/lib.sh; pr_compose up -d --no-deps --force-recreate --wait minio' 2>&1 | grep -v level=warning
bash tooling/t02.sh P1
echo "P1 exit=$?"
bash tooling/t02.sh P2
echo "P2 exit=$?"
