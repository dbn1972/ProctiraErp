import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import YAML from 'yaml';

import { buildComposeArgs } from '../../foundation/index.js';

import {
  DRILLS,
  drillCaseIds,
  selectDrills,
  TOXIC_NAME,
  toxicAddArgs,
  toxicRemoveArgs,
} from './drills.js';
import { parsePs } from './faults.js';

const here = __dirname;

describe('drill catalogue', () => {
  it('covers every fault target the brief names', () => {
    const targets = new Set(DRILLS.map((d) => d.target));
    for (const t of ['postgres', 'redis', 'rabbitmq', 'kafka', 'keycloak', 'gateway2'])
      expect(targets.has(t as never)).toBe(true);
    expect(DRILLS.some((d) => d.kind === 'network')).toBe(true);
  });

  it('has unique drill ids and unique case ids', () => {
    expect(new Set(DRILLS.map((d) => d.id)).size).toBe(DRILLS.length);
    const cases = DRILLS.flatMap(drillCaseIds);
    expect(new Set(cases).size).toBe(cases.length);
  });

  it('expects readiness to drop only for the gateway readiness dependencies (Postgres, Redis)', () => {
    for (const d of DRILLS) {
      if (d.readiness === 'down') expect(['postgres', 'redis', 'rabbitmq']).toContain(d.target);
      if (['kafka', 'keycloak', 'gateway2'].includes(d.target)) expect(d.readiness).toBe('up');
    }
    expect(DRILLS.filter((d) => d.target === 'rabbitmq').every((d) => d.readiness === 'up')).toBe(
      true,
    );
  });

  it('selectDrills filters by id or substring; none selects nothing', () => {
    expect(selectDrills(undefined)).toHaveLength(DRILLS.length);
    expect(selectDrills('none')).toEqual([]);
    expect(selectDrills('chaos:postgres:kill').map((d) => d.id)).toEqual(['chaos:postgres:kill']);
    expect(selectDrills('gateway2').every((d) => d.target === 'gateway2')).toBe(true);
  });

  it('records the optional cases only where they apply', () => {
    const rabbit = DRILLS.find((d) => d.id === 'chaos:rabbitmq:kill')!;
    expect(drillCaseIds(rabbit)).toContain('chaos:rabbitmq:kill:outbox');
    expect(drillCaseIds(rabbit)).toContain(
      'chaos:rabbitmq:kill:worker-recovery:exam-document-worker',
    );
    const kc = DRILLS.find((d) => d.id === 'chaos:keycloak:kill')!;
    expect(drillCaseIds(kc)).toContain('chaos:keycloak:kill:login-graceful');
    const latency = DRILLS.find((d) => d.id === 'net:postgres:latency')!;
    expect(drillCaseIds(latency).some((c) => c.endsWith(':readiness'))).toBe(false);
  });
});

describe('toxics', () => {
  it('builds toxiproxy-cli add/remove arguments with one fixed toxic name', () => {
    expect(toxicAddArgs('latency', 'postgres')).toEqual([
      'toxic',
      'add',
      '-t',
      'latency',
      '-a',
      'latency=2000',
      '-a',
      'jitter=200',
      '-n',
      TOXIC_NAME,
      'postgres',
    ]);
    expect(toxicAddArgs('timeout', 'redis')).toEqual([
      'toxic',
      'add',
      '-t',
      'timeout',
      '-a',
      'timeout=0',
      '-n',
      TOXIC_NAME,
      'redis',
    ]);
    expect(toxicAddArgs('reset_peer', 'postgres')).toContain('reset_peer');
    expect(toxicAddArgs('bandwidth', 'postgres')).toContain('rate=8');
    expect(toxicRemoveArgs('kafka')).toEqual(['toxic', 'remove', '-n', TOXIC_NAME, 'kafka']);
  });
});

describe('toxiproxy overlay', () => {
  const overlay = YAML.parse(readFileSync(join(here, 'toxiproxy.compose.yml'), 'utf8'), {
    customTags: [
      { tag: '!reset', collection: 'seq', resolve: () => new YAML.YAMLSeq() },
      { tag: '!override', collection: 'seq', resolve: (v: YAML.YAMLSeq) => v },
    ],
  }) as {
    services: Record<
      string,
      {
        image?: string;
        ports?: unknown[];
        depends_on?: Record<string, unknown>;
        labels?: Record<string, string>;
      }
    >;
  };
  const proxies = JSON.parse(readFileSync(join(here, 'toxiproxy.json'), 'utf8')) as Array<{
    name: string;
    listen: string;
    upstream: string;
  }>;

  it('pins the toxiproxy image by digest and labels it for teardown', () => {
    expect(overlay.services['toxiproxy']!.image).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect(Object.keys(overlay.services['toxiproxy']!.labels ?? {})).toContain(
      'com.proctira.aitest.unit',
    );
  });

  it('publishes one host port per proxy listener and every datastore depends on the proxy', () => {
    const published = (overlay.services['toxiproxy']!.ports as string[]).map((p) =>
      p.split(':').pop(),
    );
    for (const p of proxies) expect(published).toContain(p.listen.split(':')[1]);
    for (const p of proxies) {
      expect(p.upstream.split(':')[0]).toBe(p.name);
      expect(overlay.services[p.name]?.depends_on).toHaveProperty('toxiproxy');
    }
  });

  it('is passed to compose only for an aitest project', () => {
    const t = {
      project: 'proctira-aitest-t08-resilience-recovery',
      repoRoot: '/r',
      envFile: '/e',
      extraComposeFiles: ['src/tracks/t08-resilience-recovery/toxiproxy.compose.yml'],
    };
    expect(buildComposeArgs(t, ['kill', 'postgres'])).toContain(
      '/r/tools/aitest/src/tracks/t08-resilience-recovery/toxiproxy.compose.yml',
    );
    expect(() =>
      buildComposeArgs({ ...t, project: 'proctira-uatenv' }, ['kill', 'postgres']),
    ).toThrow(/only proctira-aitest/);
    expect(() =>
      buildComposeArgs({ ...t, project: 'proctira-erp' }, ['pause', 'postgres']),
    ).toThrow();
  });
});

describe('parsePs', () => {
  it('reads both the line-delimited and the array form of compose ps --format json', () => {
    expect(parsePs('{"Service":"postgres","State":"running","Health":"healthy"}\n')).toEqual([
      { Service: 'postgres', State: 'running', Health: 'healthy' },
    ]);
    expect(parsePs('[{"Service":"redis","State":"exited"}]')).toEqual([
      { Service: 'redis', State: 'exited' },
    ]);
    expect(parsePs('')).toEqual([]);
  });
});
