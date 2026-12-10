/**
 * PRC-M626: bootstrap run records never hold adapter secrets.
 *
 * Failing-first: on base the service stored the raw adapter configs on every
 * step and on finalize, so the run record carried the database and Redis
 * passwords, the S3 keys and the RabbitMQ URL password. With the fix the record
 * holds '[REDACTED]' in their place and, when a secret sink is configured, only
 * the references it returned.
 */
import { createLogger } from '@proctira/logging';
import { describe, expect, it } from 'vitest';
import { InMemoryBootstrapStore } from './bootstrap-store';
import { InstallServiceImpl } from './install-service';
import type { InstallSecretSink } from './secret-redaction';

const SECRETS = ['db-pass-M626', 'AKIA-M626', 's3-secret-M626', 'redis-pass-M626', 'mq-pass-M626'];

async function bootstrap(secretSink?: InstallSecretSink) {
  const store = new InMemoryBootstrapStore();
  const service = new InstallServiceImpl({
    logger: createLogger({ name: 'install-m626', level: 'silent' }),
    store,
    ...(secretSink ? { secretSink } : {}),
  });
  expect(
    (
      await service.configureCDN({
        adapter: 'nginx',
        baseUrl: 'https://cdn.example.com',
        tenantAware: true,
      })
    ).success,
  ).toBe(true);
  expect(
    (
      await service.configureDatabase({
        provider: 'postgresql',
        host: 'db.internal',
        port: 5432,
        database: 'proctira',
        username: 'admin',
        password: 'db-pass-M626',
      })
    ).success,
  ).toBe(true);
  const afterDatabase = JSON.stringify(store.getAllRuns());
  expect(
    (
      await service.configureStorage({
        adapter: 's3',
        bucket: 'proctira-files',
        region: 'ap-south-1',
        accessKeyId: 'AKIA-M626',
        secretAccessKey: 's3-secret-M626',
      })
    ).success,
  ).toBe(true);
  expect(
    (
      await service.configureCache({
        adapter: 'redis',
        host: 'cache.internal',
        port: 6379,
        password: 'redis-pass-M626',
      })
    ).success,
  ).toBe(true);
  expect(
    (
      await service.configureQueue({
        backend: 'rabbitmq',
        rabbitmq: { url: 'amqps://mq-user:mq-pass-M626@mq.example.com:5671', exchange: 'proctira' },
      })
    ).success,
  ).toBe(true);
  expect((await service.finalizeBootstrap()).success).toBe(true);
  return { store, afterDatabase, run: store.getAllRuns()[0]! };
}

describe('PRC-M626 bootstrap run records are redacted', () => {
  it('no secret value is stored on any step or on finalize', async () => {
    const { afterDatabase, run } = await bootstrap();
    const stored = JSON.stringify(run);
    for (const secret of SECRETS) {
      expect(stored).not.toContain(secret);
      expect(afterDatabase).not.toContain(secret);
    }
    const configs = run.adapterConfigs as Record<string, Record<string, unknown>>;
    expect(configs['database']).toMatchObject({ username: 'admin', password: '[REDACTED]' });
    expect(configs['storage']).toMatchObject({
      accessKeyId: '[REDACTED]',
      secretAccessKey: '[REDACTED]',
    });
    expect(configs['cache']).toMatchObject({ password: '[REDACTED]' });
    expect((configs['queue']!['rabbitmq'] as { url: string }).url).toBe(
      'amqps://mq-user:[REDACTED]@mq.example.com:5671',
    );
    expect(run.secretRefs ?? {}).toEqual({});
  });

  it('with a secret sink only the returned references are stored', async () => {
    const vault = new Map<string, string>();
    const sink: InstallSecretSink = {
      async storeSecret(runId, path, value) {
        const ref = `vault://install/${runId}/${path}`;
        vault.set(ref, value);
        return ref;
      },
    };
    const { run } = await bootstrap(sink);
    expect(Object.keys(run.secretRefs ?? {}).sort()).toEqual([
      'cache.password',
      'database.password',
      'queue.rabbitmq.url',
      'storage.accessKeyId',
      'storage.secretAccessKey',
    ]);
    expect(vault.get(run.secretRefs!['database.password']!)).toBe('db-pass-M626');
    expect(vault.get(run.secretRefs!['queue.rabbitmq.url']!)).toBe('mq-pass-M626');
    const stored = JSON.stringify(run);
    for (const secret of SECRETS) expect(stored).not.toContain(secret);
  });
});
