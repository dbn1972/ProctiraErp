/**
 * PRC-L187: structural alert-rule check for validate-observability.mjs.
 *
 * Takes a parsed Prometheus rules document (js-yaml output) and returns the
 * failures for the expected alert names. A name only counts when it is a real
 * `alert:` rule with a non-empty `expr` and `for`; a commented-out rule or a
 * name mentioned in a comment/annotation no longer satisfies the check.
 *
 * @param {unknown} doc parsed YAML
 * @param {string[]} expected alert names that must be present
 * @returns {string[]} failure messages (empty when OK)
 */
export function checkAlertRules(doc, expected) {
  const failures = [];
  const groups = doc && typeof doc === 'object' && Array.isArray(doc.groups) ? doc.groups : null;
  if (!groups) return ['rules file has no `groups:` list'];
  const rules = new Map();
  for (const group of groups) {
    for (const rule of Array.isArray(group?.rules) ? group.rules : []) {
      if (typeof rule?.alert !== 'string') continue;
      if (rules.has(rule.alert)) failures.push(`duplicate alert rule ${rule.alert}`);
      rules.set(rule.alert, rule);
    }
  }
  for (const name of expected) {
    const rule = rules.get(name);
    if (!rule) {
      failures.push(`missing rule ${name}`);
      continue;
    }
    const expr = typeof rule.expr === 'string' ? rule.expr.trim() : rule.expr;
    if (expr === undefined || expr === null || expr === '') {
      failures.push(`rule ${name} has no expr`);
    }
    if (typeof rule.for !== 'string' || rule.for.trim() === '') {
      failures.push(`rule ${name} has no for duration`);
    }
  }
  return failures;
}

/** Severities Alertmanager routes (alertmanager.yml.tpl): critical → page, warning → Slack. */
export const ALERT_SEVERITIES = Object.freeze(['critical', 'warning', 'info']);

/** Every alert links to its own runbook in this repository. */
export const RUNBOOK_URL_PREFIX =
  'https://github.com/dbn1972/ProctiraErp/blob/main/docs/runbooks/alerts/';

/** Repository path of the runbook for `alertName`. */
export function alertRunbookPath(alertName) {
  return `docs/runbooks/alerts/${alertName}.md`;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Prod-readiness Track 3: severity and runbook contract for every alert in a
 * rules document. Each alert needs `labels.severity` in {@link ALERT_SEVERITIES},
 * `annotations.summary` and `annotations.description`, and
 * `annotations.runbook_url` equal to RUNBOOK_URL_PREFIX + `<AlertName>.md`,
 * with that runbook file present.
 *
 * @param {unknown} doc parsed YAML
 * @param {(repoPath: string) => boolean} runbookExists whether a repo-relative file exists
 * @returns {string[]} failure messages (empty when OK)
 */
export function checkAlertContract(doc, runbookExists) {
  const groups = doc && typeof doc === 'object' && Array.isArray(doc.groups) ? doc.groups : null;
  if (!groups) return ['rules file has no `groups:` list'];
  const failures = [];
  for (const group of groups) {
    for (const rule of Array.isArray(group?.rules) ? group.rules : []) {
      if (typeof rule?.alert !== 'string') continue;
      const name = rule.alert;
      const severity = rule.labels?.severity;
      if (!ALERT_SEVERITIES.includes(severity)) {
        failures.push(
          `alert ${name} severity ${JSON.stringify(severity)} is not one of ${ALERT_SEVERITIES.join('|')}`,
        );
      }
      const annotations = rule.annotations ?? {};
      for (const key of ['summary', 'description']) {
        if (!nonEmptyString(annotations[key])) failures.push(`alert ${name} has no ${key}`);
      }
      const expectedUrl = `${RUNBOOK_URL_PREFIX}${name}.md`;
      if (annotations.runbook_url !== expectedUrl) {
        failures.push(
          `alert ${name} runbook_url ${JSON.stringify(annotations.runbook_url)} must be ${expectedUrl}`,
        );
      }
      if (!runbookExists(alertRunbookPath(name))) {
        failures.push(`alert ${name} has no runbook at ${alertRunbookPath(name)}`);
      }
    }
  }
  return failures;
}
