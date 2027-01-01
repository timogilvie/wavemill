import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveJourneyTiming } from './timing.mjs';

test('reports completed ticks with exclusive callee time across a monitor restart', () => {
  const report = deriveJourneyTiming([
    '42\tstart\t100',
    '42\tstep\tchild\t130\t150',
    '42\tstep\tparent\t110\t170',
    '42\tspawns\t2\t1\t3',
    'harness\ttend\t120\t160',
    '42\tfinish\t1\t180\t185',
    '42\tstart\t190',
    '43\tstart\t200',
    '43\tfinish\t2\t220\t230',
    '43\tfinish\t3\t240',
  ].join('\n'));
  assert.deepEqual(report.ticks[0], {
    tick: 1,
    monitorPid: 42,
    elapsedMs: 85,
    calleesMs: { parent: 40, child: 20, timingAndTickAdvance: 5, unattributed: 20 },
    spawns: { node: 2, gh: 1, jq: 3 },
  });
  assert.equal(report.ticks[1].tick, 2);
  assert.equal(report.incompletePasses, 1);
  assert.equal(report.totalMs, 115);
  assert.equal(report.betweenTickMs, 5);
  assert.equal(report.harnessMs.tend, 40);
  assert.deepEqual(report.topCallees[0], { name: 'parent', elapsedMs: 40, share: 40 / 115 });
});

test('reports missing data without fabricating a completed monitor pass', () => {
  assert.deepEqual(deriveJourneyTiming(''), {
    ticks: [],
    incompletePasses: 0,
    totalMs: 0,
    betweenTickMs: 0,
    topCallees: [],
    harnessMs: { setup: 0, tend: 0, teardown: 0 },
  });
});
