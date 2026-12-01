/**
 * UAT gateway artifact storage (E3C-N3, UATENV-D47). Transcript issue, report cards and board
 * exports write files under SIS_TRANSCRIPT_DIR / SIS_BOARD_EXPORT_DIR and fail closed (503
 * ARTIFACT_STORAGE_NOT_CONFIGURED) when a deployed gateway has no directory. UAT gives the
 * gateway a persistent named volume, owned by the image's non-root user, points both
 * variables inside it, and keeps the volume in the encrypted nightly backup.
 *
 *   node --test tools/scripts/uatenv/uatenv-artifacts.test.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const HERE = join(ROOT, 'tools/scripts/uatenv');
const src = (f) => readFileSync(join(HERE, f), 'utf8');
const overlayText = readFileSync(
  join(ROOT, 'infrastructure/uat-ec2/docker-compose.uatenv.yml'),
  'utf8',
);
const overlay = parse(overlayText.replace(/ !(override|reset)\b/g, ''));
const MOUNT = '/var/lib/proctira/artifacts';
const VOLUME = 'gateway-artifacts';
const INIT = 'gateway-artifacts-init';
const DIR_KEYS = ['SIS_TRANSCRIPT_DIR', 'SIS_BOARD_EXPORT_DIR'];
const mounts = (svc) => (svc.volumes ?? []).map((v) => (typeof v === 'string' ? v : ''));

test('the gateway mounts the persistent artifacts volume', () => {
  assert.ok(overlay.volumes && VOLUME in overlay.volumes, `top-level volume ${VOLUME}`);
  assert.ok(
    mounts(overlay.services['api-gateway']).includes(`${VOLUME}:${MOUNT}`),
    `api-gateway mounts ${VOLUME} at ${MOUNT}`,
  );
});

test('SIS_TRANSCRIPT_DIR and SIS_BOARD_EXPORT_DIR reach the gateway and compose refuses to start without them', () => {
  const env = overlay.services['api-gateway'].environment ?? {};
  for (const k of DIR_KEYS) {
    assert.match(String(env[k]), new RegExp(`^\\$\\{${k}:\\?.+\\}$`), `${k} is required`);
  }
});

test('uatenv-secrets.sh writes both directories inside the mounted volume, once', () => {
  const home = mkdtempSync(join(tmpdir(), 'uatenv-art-'));
  try {
    const run = () =>
      spawnSync('bash', [join(HERE, 'uatenv-secrets.sh')], {
        env: { PATH: process.env.PATH, HOME: home, UATENV_HOME: home },
        encoding: 'utf8',
      });
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    const lines = () =>
      readFileSync(join(home, 'secrets/uatenv.env'), 'utf8')
        .split('\n')
        .filter((l) => DIR_KEYS.some((k) => l.startsWith(`${k}=`)));
    const before = lines();
    assert.equal(before.length, DIR_KEYS.length, before.join('\n'));
    for (const l of before) {
      const value = l.slice(l.indexOf('=') + 1);
      assert.ok(value.startsWith(`${MOUNT}/`), `${l} is inside ${MOUNT}`);
    }
    assert.equal(run().status, 0);
    assert.deepEqual(lines(), before, 'a re-run duplicated or changed the keys');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a one-shot init gives the volume to the gateway user before the gateway starts', () => {
  const init = overlay.services[INIT];
  assert.ok(init, `${INIT} service`);
  assert.equal(init.image, 'proctira/api-gateway:uatenv-${UATENV_TAG:?Set UATENV_TAG}');
  assert.equal(init.pull_policy, 'never');
  assert.equal(init.network_mode, 'none');
  assert.equal(init.restart, 'no');
  assert.ok(mounts(init).includes(`${VOLUME}:${MOUNT}`));
  assert.match(init.entrypoint.join(' '), new RegExp(`chown fastify:nodejs ${MOUNT}`));
  assert.deepEqual(init.cap_drop, ['ALL']);
  assert.equal(
    overlay.services['api-gateway'].depends_on?.[INIT]?.condition,
    'service_completed_successfully',
  );
});

test('the nightly backup archives the volume gpg-encrypted, with retention and no plaintext copy', () => {
  const b = src('uatenv-backup.sh');
  assert.match(
    b,
    new RegExp(
      `uatenv_compose run --rm --no-deps -T --user fastify --entrypoint tar ${INIT} -C ${MOUNT} -cf - \\. \\|`,
    ),
  );
  assert.match(
    b,
    /gpg --batch --yes --trust-model always -r "\$BACKUP_GPG_RECIPIENT" -o "\$ART_OUT"/,
  );
  assert.match(b, /ART_OUT="\$UATENV_BACKUPS\/gateway-artifacts-\$TS\.tar\.gpg"/);
  assert.match(b, /-name 'gateway-artifacts-\*\.tar\.gpg' -mtime/);
  assert.doesNotMatch(b, /gateway-artifacts-\$TS\.tar"? *(>|$)/m, 'no plaintext archive');
});

test('UAT_ENVIRONMENT.md documents the volume backup and its restore', () => {
  const doc = readFileSync(join(ROOT, 'docs/testing/uat/UAT_ENVIRONMENT.md'), 'utf8');
  assert.match(doc, /gateway-artifacts-<ts>\.tar\.gpg/);
  assert.match(doc, /SIS_TRANSCRIPT_DIR/);
  assert.match(doc, /-xf -/);
});
