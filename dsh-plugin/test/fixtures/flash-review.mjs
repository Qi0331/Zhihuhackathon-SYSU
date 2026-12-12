import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hash, issue, original, samples, settings } from './flash.mjs';

// In this six-case retest only, suggest dropping a redundant uncertainty
// sign-off. Keep the hypothesis itself and any specific untested conditions.
export function trimHedge(text) {
  return text.replace(/((?:我怀疑|可能)[^，。！？；]{1,50})，(?:不过|但)?(?:现在|目前)?还没(?:有)?证据能确定。$/u, '$1。');
}

export function reviewTemplate(report) {
  const edits = {};
  if (report.settings.prompt === settings.prompt) {
    for (const row of report.rows) {
      if (row.decision !== 'review') continue;
      const draft = trimHedge(row.candidate);
      if (draft !== row.candidate) edits[row.id] = draft;
    }
  }
  return {
    digest: hash(JSON.stringify(report)),
    ...(Object.keys(edits).length ? { edits } : {}),
    decisions: Object.fromEntries(report.rows.map(row => [row.id,
      row.decision === 'review' ? 'pending' : 'reject:' + row.reason])),
  };
}

// Review binds decisions to the entire exact run. A new invocation, modified
// candidate or changed annotation requires a new review. Never take prose from it.
export function reviewed(report, review) {
  const trial = report.settings.prompt === original.settings.prompt ? original : { settings, samples };
  const cases = trial.samples;
  assert.deepEqual(report.settings, trial.settings);
  assert.ok(report.done && !report.failure && !report.attemptsToExecuteTools);
  assert.equal(review.digest, hash(JSON.stringify(report)), 'Review is for a different report');
  const { edits } = reviewTemplate(report);
  assert.deepEqual(review.edits, edits, 'Review the exact wording before synthesizing');
  assert.equal(report.requests, cases.length);
  assert.deepEqual(report.rows.map(row => row.id), cases.map(s => s.id));
  assert.deepEqual(Object.keys(review.decisions).sort(), cases.map(s => s.id));
  const approved = [];
  for (const [i, row] of report.rows.entries()) {
    const { id, status, text, facts } = cases[i];
    const decision = review.decisions[id];
    assert.ok(decision === 'approve' || /^reject:.+/.test(decision), 'Incomplete review ' + id);
    if (decision !== 'approve') continue;
    assert.ok(row.decision === 'review' && row.thinking && row.finish === 'stop' && !row.reason &&
      typeof row.candidate === 'string' && !issue(text, row.candidate), 'Ineligible candidate ' + id);
    const spoken = edits?.[id] ?? row.candidate;
    assert.ok(!issue(text, spoken), 'Ineligible edit ' + id);
    approved.push({ id, text: spoken, facts, status });
  }
  assert.ok(approved.length, 'No approved samples');
  return approved;
}

export function readTrial(workspace, folder) {
  assert.match(folder, /^run-[a-zA-Z0-9]+$/);
  const read = name => JSON.parse(readFileSync(join(workspace, folder, name), 'utf8'));
  const report = read('flash.json');
  return { version: report.settings.prompt === settings.prompt ? 'V2.2' : 'V2',
    samples: reviewed(report, read('flash-review.json')) };
}

export function readBatch(workspace, folder) {
  return readTrial(workspace, folder).samples;
}
