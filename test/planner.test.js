import test from 'node:test';
import assert from 'node:assert/strict';
import { planResync } from '../src/planner.js';

function makeObject(id, faultDomain, components, extra = {}) {
  return {
    id,
    faultDomain,
    components: components.map((suffix, i) => ({
      id: `${id}-c${i}`,
      state: suffix.state ?? 'degraded',
      progress: suffix.progress ?? 0,
      ioCost: suffix.ioCost ?? 1,
    })),
    ...extra,
  };
}

test('multi-object concurrency respects fault domain I/O budget', () => {
  const plan = planResync({
    faultDomains: [{ id: 'fd1', ioBudget: 2 }],
    objects: [
      makeObject('obj-a', 'fd1', [{}, {}]),
      makeObject('obj-b', 'fd1', [{}, {}]),
    ],
    progressPerRound: 50,
    maxRounds: 10,
  });

  for (const round of plan.rounds) {
    assert.ok(
      round.domainUsage.fd1.used <= 2,
      `round ${round.round} exceeds fd1 budget`,
    );
  }
  // 4 components, 2 per round -> first round schedules exactly 2, defers 2.
  assert.equal(plan.rounds[0].scheduled.length, 2);
  assert.equal(plan.rounds[0].deferred.length, 2);
  assert.equal(plan.remainingRisk.pendingComponents.length, 0);
  assert.deepEqual(plan.remainingRisk.degradedObjects, []);
});

test('degraded objects get priority over non-degraded ones', () => {
  const plan = planResync({
    faultDomains: [{ id: 'fd1', ioBudget: 1 }],
    objects: [
      makeObject('obj-low', 'fd1', [{}]),
      makeObject('obj-high', 'fd1', [{}], { degraded: true }),
    ],
    progressPerRound: 100,
    maxRounds: 5,
  });

  assert.equal(plan.rounds[0].scheduled[0].objectId, 'obj-high');
  assert.equal(plan.rebuildOrder[0], 'obj-high');
});

test('single fault domain overload is reported and work is deferred', () => {
  const plan = planResync({
    faultDomains: [{ id: 'fd1', ioBudget: 1 }],
    objects: [
      makeObject('obj-a', 'fd1', [{}, {}, {}]),
    ],
    progressPerRound: 100,
    maxRounds: 5,
  });

  assert.ok(plan.rounds[0].overloadedDomains.includes('fd1'));
  assert.ok(plan.remainingRisk.overloadedDomains.includes('fd1'));
  assert.equal(plan.rounds[0].deferred.length, 2);
  // Eventually everything still completes within the round limit.
  assert.equal(plan.remainingRisk.pendingComponents.length, 0);
});

test('component-failed event mid-resync adds work and re-degrades the object', () => {
  const plan = planResync({
    faultDomains: [{ id: 'fd1', ioBudget: 4 }],
    objects: [
      makeObject('obj-a', 'fd1', [
        { state: 'active', progress: 100 },
        { state: 'active', progress: 100 },
      ]),
    ],
    events: [{ type: 'component-failed', componentId: 'obj-a-c1', atRound: 1 }],
    progressPerRound: 100,
    maxRounds: 5,
  });

  assert.ok(plan.eventLog.some((line) => line.includes('obj-a-c1 failed')));
  // Round 1 must schedule the failed component for rebuild.
  const round1 = plan.rounds.find((r) => r.round === 1);
  assert.ok(round1.scheduled.some((s) => s.componentId === 'obj-a-c1'));
  // After rebuild the object recovers.
  assert.deepEqual(plan.remainingRisk.degradedObjects, []);
  assert.equal(plan.remainingRisk.pendingComponents.length, 0);
});

test('rebuild-paused objects are excluded from scheduling until resumed', () => {
  const plan = planResync({
    faultDomains: [{ id: 'fd1', ioBudget: 2 }],
    objects: [
      makeObject('obj-paused', 'fd1', [{}]),
      makeObject('obj-active', 'fd1', [{}]),
    ],
    events: [
      { type: 'rebuild-paused', objectId: 'obj-paused', atRound: 0 },
      { type: 'rebuild-resumed', objectId: 'obj-paused', atRound: 2 },
    ],
    progressPerRound: 100,
    maxRounds: 6,
  });

  const round0 = plan.rounds.find((r) => r.round === 0);
  assert.ok(round0.pausedObjects.includes('obj-paused'));
  assert.ok(!round0.scheduled.some((s) => s.objectId === 'obj-paused'));
  const round2 = plan.rounds.find((r) => r.round === 2);
  assert.ok(round2.scheduled.some((s) => s.objectId === 'obj-paused'));
  assert.equal(plan.remainingRisk.pendingComponents.length, 0);
});

test('stale components are only safe to clean after owner completes and refs clear', () => {
  const plan = planResync({
    faultDomains: [{ id: 'fd1', ioBudget: 4 }],
    objects: [
      makeObject('obj-done', 'fd1', [{ state: 'active', progress: 100 }]),
      makeObject('obj-busy', 'fd1', [{}]),
    ],
    staleComponents: [
      {
        id: 'stale-1',
        objectId: 'obj-done',
        faultDomain: 'fd1',
        sizeBytes: 1024,
      },
      {
        id: 'stale-2',
        objectId: 'obj-busy',
        faultDomain: 'fd1',
        sizeBytes: 2048,
      },
      {
        id: 'stale-3',
        objectId: 'obj-done',
        faultDomain: 'fd1',
        sizeBytes: 512,
        referencedBy: ['obj-busy'],
      },
    ],
    progressPerRound: 100,
    maxRounds: 5,
  });

  // After obj-busy finishes, every stale component becomes safe.
  assert.deepEqual([...plan.safeCleanup].sort(), ['stale-1', 'stale-2', 'stale-3']);
  assert.equal(plan.remainingRisk.staleBytesRemaining, 0);
});

test('stale component referenced by an unfinished object stays blocked', () => {
  const plan = planResync({
    faultDomains: [{ id: 'fd1', ioBudget: 1 }],
    objects: [makeObject('obj-done', 'fd1', [{ state: 'active', progress: 100 }])],
    staleComponents: [
      {
        id: 'stale-x',
        objectId: 'obj-done',
        faultDomain: 'fd1',
        sizeBytes: 4096,
        referencedBy: ['obj-ghost'],
      },
    ],
    maxRounds: 3,
  });

  assert.deepEqual(plan.safeCleanup, []);
  assert.equal(plan.blockedCleanup.length, 1);
  assert.match(plan.blockedCleanup[0].reason, /obj-ghost/);
  assert.equal(plan.remainingRisk.staleBytesRemaining, 4096);
});

test('io-budget-changed event relieves an overloaded fault domain', () => {
  const plan = planResync({
    faultDomains: [{ id: 'fd1', ioBudget: 1 }],
    objects: [makeObject('obj-a', 'fd1', [{}, {}, {}])],
    events: [{ type: 'io-budget-changed', faultDomain: 'fd1', ioBudget: 2, atRound: 1 }],
    progressPerRound: 100,
    maxRounds: 5,
  });

  const round0 = plan.rounds.find((r) => r.round === 0);
  assert.equal(round0.scheduled.length, 1);
  const round1 = plan.rounds.find((r) => r.round === 1);
  assert.equal(round1.domainUsage.fd1.budget, 2);
  assert.equal(round1.scheduled.length, 2);
});
