#!/usr/bin/env node
// PRT-T07-6 template check: renders alertmanager.yml.tpl with the repo renderer, groups
// fixture alerts the way the critical/warning routes do (route group_by), and renders the
// PagerDuty description and the Slack text for each group with amtool 0.27
// (`amtool template render --template.glob=/d/glob.tmpl --template.data`). The fixtures are the label shapes the T7 RUN
// sink received (results.md, evidence/sink-all.json). Asserts every notification names the
// failing object.
// Usage: node am-template-check.mjs <repo worktree>   (exit 1 on any failed assertion)
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const wt = process.argv[2];
if (!wt) throw new Error('usage: am-template-check.mjs <worktree>');
const yaml = await import(
  pathToFileURL(join(wt, 'node_modules/.pnpm/node_modules/js-yaml/dist/js-yaml.mjs')).href
).catch(async () => import(pathToFileURL(join(wt, 'node_modules/js-yaml/dist/js-yaml.mjs')).href));

const dir = mkdtempSync(join(tmpdir(), 'prt1217-t07-am-'));
chmodSync(dir, 0o755);
// amtool requires --template.glob; an empty named template satisfies it.
writeFileSync(join(dir, 'glob.tmpl'), '{{ define "prt1217.empty" }}{{ end }}');
const rendered = join(dir, 'am.yml');
execFileSync(
  'sh',
  [
    join(wt, 'infra/observability/render-alertmanager.sh'),
    join(wt, 'infra/observability/alertmanager.yml.tpl'),
    rendered,
  ],
  {
    env: {
      PATH: process.env.PATH,
      ALERT_EMAIL_TO: 'ci@example.org',
      PAGERDUTY_INTEGRATION_KEY: 'ci-placeholder-key',
      SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/ci/placeholder',
      SLACK_SECURITY_WEBHOOK_URL: 'https://hooks.slack.com/services/ci/security',
    },
    stdio: ['ignore', 'ignore', 'ignore'],
  },
);
const am = yaml.load(readFileSync(rendered, 'utf8'));
const groupBy = am.route.group_by;
const pd = am.receivers.find((r) => r.name === 'pagerduty-critical').pagerduty_configs[0];
const slack = am.receivers.find((r) => r.name === 'slack-warnings').slack_configs[0];

const RB = 'https://github.com/dbn1972/ProctiraErp/blob/main/docs/runbooks/alerts/';
const alert = (labels, annotations) => ({
  status: 'firing',
  labels,
  annotations: { runbook_url: `${RB}${labels.alertname}.md`, ...annotations },
  startsAt: '2026-12-29T22:00:00Z',
  endsAt: '0001-01-01T00:00:00Z',
  generatorURL: 'http://prometheus/graph',
  fingerprint: '0',
});
const fixtures = {
  critical: [
    alert(
      {
        alertname: 'DrCronJobFailed',
        severity: 'critical',
        team: 'ops',
        slo: 'availability',
        job: 'kube-state-metrics',
        service: 'kube-state-metrics',
        exported_namespace: 'prt1217-t07',
        job_name: 'proctira-platform-pg-backup-29976354',
        condition: 'true',
      },
      { summary: 'DR CronJob proctira-platform-pg-backup-29976354 failed', description: 'd' },
    ),
    alert(
      {
        alertname: 'LoginJourneyBurnRateFast',
        severity: 'critical',
        team: 'engineering',
        slo: 'login',
        journey: 'login',
      },
      { summary: 'Login journey burning its 99.9% error budget at 14.4x', description: 'd' },
    ),
  ],
  warning: [
    alert(
      {
        alertname: 'ReadinessProbeFailing',
        severity: 'warning',
        team: 'ops',
        slo: 'availability',
        exported_namespace: 'prt1217-t07',
        deployment: 'proctira-api-gateway',
      },
      {
        summary: 'proctira-api-gateway has unready replicas',
        description: 'Deployment prt1217-t07/proctira-api-gateway has had fewer available replicas',
      },
    ),
    alert(
      {
        alertname: 'ReadinessProbeFailing',
        severity: 'warning',
        team: 'ops',
        slo: 'availability',
        exported_namespace: 'prt1217-t07',
        deployment: 'proctira-platform-etl-worker',
      },
      {
        summary: 'proctira-platform-etl-worker has unready replicas',
        description:
          'Deployment prt1217-t07/proctira-platform-etl-worker has had fewer available replicas',
      },
    ),
  ],
};
const common = (objs) =>
  Object.fromEntries(Object.entries(objs[0]).filter(([k, v]) => objs.every((o) => o[k] === v)));
function groups(alerts) {
  const by = new Map();
  for (const a of alerts) {
    const key = groupBy.map((l) => a.labels[l] ?? '').join('\u0000');
    by.set(key, [...(by.get(key) ?? []), a]);
  }
  return [...by.values()].map((as) => ({
    receiver: 'r',
    status: 'firing',
    alerts: as,
    groupLabels: Object.fromEntries(
      groupBy.filter((l) => as[0].labels[l]).map((l) => [l, as[0].labels[l]]),
    ),
    commonLabels: common(as.map((a) => a.labels)),
    commonAnnotations: common(as.map((a) => a.annotations)),
    externalURL: 'http://alertmanager',
  }));
}
let n = 0;
function render(text, data) {
  const f = `d${n++}.json`;
  writeFileSync(join(dir, f), JSON.stringify(data));
  writeFileSync(join(dir, `${f}.tmpl`), text);
  return execFileSync(
    'timeout',
    [
      '60',
      'docker',
      'run',
      '--rm',
      '--name',
      `prt1217-t07-amtpl-${process.pid}-${n}`,
      '--network',
      'none',
      '--entrypoint',
      'sh',
      '-v',
      `${dir}:/d:ro`,
      'docker.io/prom/alertmanager:v0.27.0',
      '-c',
      `amtool template render --template.glob=/d/glob.tmpl --template.data=/d/${f} --template.text="$(cat /d/${f}.tmpl)"`,
    ],
    { encoding: 'utf8' },
  );
}
const failures = [];
const out = { groupBy, pagerduty: [], slack: [] };
for (const g of groups(fixtures.critical)) {
  const desc = render(pd.description, g).trim();
  out.pagerduty.push({ alerts: g.alerts.map((a) => a.labels.alertname), description: desc });
  for (const a of g.alerts) {
    const must = a.labels.job_name ?? a.annotations.summary;
    if (!desc.includes(must))
      failures.push(
        `PagerDuty description for ${a.labels.alertname} does not name "${must}": ${JSON.stringify(desc)}`,
      );
  }
}
for (const g of groups(fixtures.warning)) {
  const text = render(slack.text, g);
  out.slack.push({ alerts: g.alerts.map((a) => a.labels.deployment), text });
  for (const a of g.alerts) {
    if (!text.includes(a.labels.deployment))
      failures.push(
        `Slack text for ${a.labels.alertname} does not name deployment ${a.labels.deployment}`,
      );
    if (!text.includes(`*Runbook*: ${a.annotations.runbook_url}`))
      failures.push(`Slack text for ${a.labels.deployment} has no runbook line`);
  }
}
console.log(JSON.stringify(out, null, 2));
if (failures.length) {
  for (const f of failures) console.log(`FAIL: ${f}`);
  process.exit(1);
}
console.log('OK: every page and Slack message names the failing object and keeps the runbook line');
