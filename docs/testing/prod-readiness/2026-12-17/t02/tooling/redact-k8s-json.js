// Redact env values whose name looks secret (plain env values in Deployment/Pod dumps).
const fs = require('fs');
const RE = /SECRET|KEY|PEPPER|TOKEN|PASSWORD|CREDENTIAL/i;
for (const f of process.argv.slice(2)) {
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  const walk = (o) => {
    if (Array.isArray(o)) return o.forEach(walk);
    if (o && typeof o === 'object') {
      if (typeof o.name === 'string' && typeof o.value === 'string' && RE.test(o.name))
        o.value = '[REDACTED]';
      Object.values(o).forEach(walk);
    }
  };
  walk(j);
  fs.writeFileSync(f, JSON.stringify(j, null, 1));
}
