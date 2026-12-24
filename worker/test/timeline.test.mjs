import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The dashboard is one plain script, so the pieces under test are read out of it.
const src = readFileSync(new URL('../../dashboard/app.js', import.meta.url), 'utf8');
const names = src.match(/var STAGE_NAME = .*;/)[0];
const block = (name) => src.match(new RegExp(`  function ${name}\\([\\s\\S]*?\\n  }\\n`))[0];
const stageOfLines = new Function(`${names}\n${block('stageOfLines')}\nreturn stageOfLines;`)();
const payLine = (status, amount = '1000') => new Function('state', `${block('paymentLine')}\nreturn paymentLine();`)(
  { data: { tickets: [{ ticket_id: 1, status, fields: { cf_approved_claim_amount: amount } }] } });

test('every line belongs to the stage that had started by then (newest first)', () => {
  const lines = [{}, { stage: 'payment' }, {}, {}, { stage: 'assessment' }, { stage: 'documents' }, {}];
  assert.deepEqual(stageOfLines(lines), ['payment', 'payment', 'assessment', 'assessment', 'assessment', 'documents', 'intake']);
});
test('no stage headings when the brief gives none, and unknown stages are ignored', () => {
  assert.deepEqual(stageOfLines([{}, { stage: 'nonsense' }]), [null, null]);
  assert.deepEqual(stageOfLines([]), []);
});
test('the payment line says only what the ticket status shows', () => {
  assert.match(payLine('Closed'), /ticket closed; Freshdesk does not show whether it was paid$/);
  assert.match(payLine('JD4-Closed'), /payment stage closed/);
  assert.match(payLine('JD4-Pending Payment'), /waiting for payment$/);
  assert.match(payLine('JD4-Error Transaction'), /payment error/);
  assert.match(payLine('Require JD4 Action'), /with the payment team/);
  assert.match(payLine('JD3-Approved'), /no payment status yet$/);
  assert.equal(payLine('Closed', '0.0'), '');
});
