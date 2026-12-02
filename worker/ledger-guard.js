import { setKill, killed, transaction } from './control.js';
import { Ledger } from '../gateway/ledger.js';
import { DockerCli } from './container.js';

// Ledger anomaly check for the live demo lane. It runs from `watchdog --ledger-guard` and latches the same kill switch the
// owner uses. It does not repair anything. A "reason" is a short fixed string, never a receipt body or a person's text.
// Anomalies, each of which should be impossible if the gateway's own admission checks held:
//   - the ledger fails its own verification (a bad seal, count, binding or hold), so its totals can't be trusted;
//   - the policy is missing or disabled while receipts exist;
//   - today's metered total, or the lifetime total, is above the policy cap;
//   - one person's day total is above person_day_micros (the reset-carry rollup is exempt);
//   - open demo only: one visitor's, or one network's, day total is above visitor_day_micros or network_day_micros.
export function inspectLedger(store, { now = Date.now() } = {}) {
  const exists = store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='gateway_receipts'").get();
  if (!exists) return [];
  const reasons = [];
  try {
    const ledger = new Ledger(store, { clock: () => now });
    const policy = ledger.policy();
    ledger.policyVersions();
    const rows = ledger.allMeteredReceipts();
    const day = new Date(now).toISOString().slice(0, 10);
    const sum = list => list.reduce((n, row) => n + row.charged_micros, 0);
    if (sum(rows) > policy.global_micros) reasons.push('lifetime cap exceeded');
    if (sum(rows.filter(row => row.day === day)) > policy.day_micros) reasons.push('day cap exceeded');
    if (policy.person_day_micros !== undefined) {
      const people = new Set(rows.filter(row => row.day === day && row.person).map(row => row.person));
      const owners = new Set(ledger.receipts().filter(row => row.day === day).map(row => ledger.itemOwner(row.item)).filter(Boolean));
      for (const person of new Set([...people, ...owners])) {
        if (person === 'reset-carry') continue;
        if (ledger.personDayMicros(person, day) > policy.person_day_micros) { reasons.push('person daily cap exceeded'); break; }
      }
    }
    if (policy.visitor_day_micros !== undefined || policy.network_day_micros !== undefined) {
      const totals = ledger.openDoorMicros(day);
      if (policy.visitor_day_micros !== undefined && [...totals.byVisitor.values()].some(micros => micros > policy.visitor_day_micros)) reasons.push('visitor daily cap exceeded');
      if (policy.network_day_micros !== undefined && [...totals.byNetwork.values()].some(micros => micros > policy.network_day_micros)) reasons.push('network daily cap exceeded');
    }
  } catch { reasons.push('ledger failed verification'); }
  return reasons;
}

export async function ledgerGuard(store, options = {}) {
  const reasons = inspectLedger(store, options);
  if (!reasons.length) return { stopped: false, reasons };
  if (killed(store)) return { stopped: false, alreadyStopped: true, reasons };
  const report = setKill(store, true, { docker: options.docker ?? new DockerCli() });
  if (!report.file.ok || !report.database.ok) throw Error(`ledger guard could not set the emergency stop: ${report.file.error || report.database.error}`);
  transaction(store, () => {
    store.db.prepare('INSERT INTO worker_history(action,at) VALUES(?,?)').run(`ledger.guard.stop:${reasons.join(',')}`, new Date(options.now ?? Date.now()).toISOString());
  });
  return { stopped: true, reasons, builders: report.builders };
}
