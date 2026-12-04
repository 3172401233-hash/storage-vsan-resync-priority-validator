/**
 * Simulated vSAN resync planner.
 *
 * NOTE: every vSAN concept here (objects, components, fault domains,
 * resync progress, I/O budgets, stale components) is a SIMULATION.
 * Nothing in this module talks to a real vSAN cluster.
 */

export const COMPONENT_STATE = Object.freeze({
  ACTIVE: 'active',
  DEGRADED: 'degraded',
  FAILED: 'failed',
});

const DEFAULT_PROGRESS_PER_ROUND = 25;
const DEFAULT_IO_COST = 1;

function normalizeInput(input) {
  const faultDomains = new Map();
  for (const fd of input.faultDomains ?? []) {
    faultDomains.set(fd.id, {
      id: fd.id,
      ioBudget: fd.ioBudget ?? 0,
    });
  }

  const objects = new Map();
  const components = new Map();
  for (const obj of input.objects ?? []) {
    const record = {
      id: obj.id,
      faultDomain: obj.faultDomain,
      degraded: Boolean(obj.degraded),
      paused: Boolean(obj.paused),
      priority: obj.priority ?? 0,
      completed: false,
    };
    objects.set(obj.id, record);
    for (const comp of obj.components ?? []) {
      components.set(comp.id, {
        id: comp.id,
        objectId: obj.id,
        faultDomain: comp.faultDomain ?? obj.faultDomain,
        state: comp.state ?? COMPONENT_STATE.ACTIVE,
        progress: comp.progress ?? (comp.state && comp.state !== COMPONENT_STATE.ACTIVE ? 0 : 100),
        ioCost: comp.ioCost ?? DEFAULT_IO_COST,
      });
    }
  }

  const staleComponents = new Map();
  for (const stale of input.staleComponents ?? []) {
    staleComponents.set(stale.id, {
      id: stale.id,
      objectId: stale.objectId ?? null,
      faultDomain: stale.faultDomain ?? null,
      sizeBytes: stale.sizeBytes ?? 0,
      referencedBy: new Set(stale.referencedBy ?? []),
    });
  }

  const events = [...(input.events ?? [])].sort(
    (a, b) => (a.atRound ?? 0) - (b.atRound ?? 0),
  );

  return {
    faultDomains,
    objects,
    components,
    staleComponents,
    events,
    maxRounds: input.maxRounds ?? 32,
    progressPerRound: input.progressPerRound ?? DEFAULT_PROGRESS_PER_ROUND,
  };
}

function componentNeedsResync(comp) {
  return (
    comp.state !== COMPONENT_STATE.ACTIVE || comp.progress < 100
  );
}

function refreshObjectState(objects, components) {
  for (const obj of objects.values()) {
    const comps = [...components.values()].filter((c) => c.objectId === obj.id);
    const pending = comps.filter(componentNeedsResync);
    obj.completed = pending.length === 0;
    if (comps.some((c) => c.state === COMPONENT_STATE.FAILED)) {
      obj.degraded = true;
    }
  }
}

function applyEvent(state, event, log) {
  const { objects, components, faultDomains } = state;
  switch (event.type) {
    case 'component-failed': {
      const comp = components.get(event.componentId);
      if (comp) {
        comp.state = COMPONENT_STATE.FAILED;
        comp.progress = 0;
        const obj = objects.get(comp.objectId);
        if (obj) obj.degraded = true;
        log.push(`round ${event.atRound ?? 0}: component ${comp.id} failed`);
      }
      break;
    }
    case 'object-degraded': {
      const obj = objects.get(event.objectId);
      if (obj) {
        obj.degraded = true;
        log.push(`round ${event.atRound ?? 0}: object ${obj.id} degraded`);
      }
      break;
    }
    case 'rebuild-paused': {
      const obj = objects.get(event.objectId);
      if (obj) {
        obj.paused = true;
        log.push(`round ${event.atRound ?? 0}: rebuild paused for ${obj.id}`);
      }
      break;
    }
    case 'rebuild-resumed': {
      const obj = objects.get(event.objectId);
      if (obj) {
        obj.paused = false;
        log.push(`round ${event.atRound ?? 0}: rebuild resumed for ${obj.id}`);
      }
      break;
    }
    case 'io-budget-changed': {
      const fd = faultDomains.get(event.faultDomain);
      if (fd && typeof event.ioBudget === 'number') {
        fd.ioBudget = event.ioBudget;
        log.push(
          `round ${event.atRound ?? 0}: io budget of ${fd.id} -> ${event.ioBudget}`,
        );
      }
      break;
    }
    default:
      log.push(`round ${event.atRound ?? 0}: ignored unknown event ${event.type}`);
  }
}

function priorityOf(comp, obj) {
  let score = obj.priority * 10;
  if (obj.degraded) score += 1000;
  if (comp.state === COMPONENT_STATE.FAILED) score += 100;
  else if (comp.state === COMPONENT_STATE.DEGRADED) score += 50;
  score += 100 - comp.progress;
  return score;
}

function computeSafeCleanup(state) {
  const { objects, staleComponents } = state;
  const safe = [];
  const blocked = [];
  for (const stale of staleComponents.values()) {
    const owner = stale.objectId ? objects.get(stale.objectId) : null;
    const ownerDone = !owner || owner.completed;
    const activeRefs = [...stale.referencedBy].filter((ref) => {
      const refObj = objects.get(ref);
      return refObj ? !refObj.completed : true;
    });
    if (ownerDone && activeRefs.length === 0) {
      safe.push(stale.id);
    } else {
      blocked.push({
        id: stale.id,
        reason: !ownerDone
          ? `owner object ${stale.objectId} still resyncing`
          : `still referenced by ${activeRefs.join(', ')}`,
      });
    }
  }
  return { safe, blocked };
}

/**
 * Plan a simulated vSAN resync.
 *
 * @param {object} input
 * @param {Array<{id:string, ioBudget:number}>} input.faultDomains
 * @param {Array<object>} input.objects objects with components
 * @param {Array<object>} [input.staleComponents] stale components left after rebuild
 * @param {Array<object>} [input.events] recovery events, optionally with atRound
 * @param {number} [input.maxRounds]
 * @param {number} [input.progressPerRound]
 */
export function planResync(input) {
  const state = normalizeInput(input);
  const { objects, components, faultDomains, staleComponents, events } = state;

  const rounds = [];
  const eventLog = [];
  const completionOrder = [];
  const firstScheduledRound = new Map();

  let eventCursor = 0;
  for (let round = 0; round < state.maxRounds; round += 1) {
    while (eventCursor < events.length && (events[eventCursor].atRound ?? 0) <= round) {
      applyEvent(state, events[eventCursor], eventLog);
      eventCursor += 1;
    }

    refreshObjectState(objects, components);
    for (const obj of objects.values()) {
      if (obj.completed && !completionOrder.includes(obj.id)) {
        completionOrder.push(obj.id);
      }
    }

    const candidates = [...components.values()]
      .filter(componentNeedsResync)
      .filter((comp) => !objects.get(comp.objectId)?.paused)
      .map((comp) => ({
        comp,
        score: priorityOf(comp, objects.get(comp.objectId)),
      }))
      .sort((a, b) => b.score - a.score || a.comp.id.localeCompare(b.comp.id));

    const budgetLeft = new Map(
      [...faultDomains.values()].map((fd) => [fd.id, fd.ioBudget]),
    );
    const scheduled = [];
    const deferred = [];
    for (const { comp, score } of candidates) {
      const left = budgetLeft.get(comp.faultDomain) ?? 0;
      if (left >= comp.ioCost) {
        budgetLeft.set(comp.faultDomain, left - comp.ioCost);
        scheduled.push({ comp, score });
        if (!firstScheduledRound.has(comp.objectId)) {
          firstScheduledRound.set(comp.objectId, round);
        }
      } else {
        deferred.push(comp);
      }
    }

    for (const { comp } of scheduled) {
      comp.progress = Math.min(100, comp.progress + state.progressPerRound);
      if (comp.progress >= 100) {
        comp.state = COMPONENT_STATE.ACTIVE;
      }
    }

    const domainUsage = {};
    const overloadedDomains = [];
    for (const fd of faultDomains.values()) {
      const used = fd.ioBudget - (budgetLeft.get(fd.id) ?? 0);
      const demand = candidates
        .filter(({ comp }) => comp.faultDomain === fd.id)
        .reduce((sum, { comp }) => sum + comp.ioCost, 0);
      domainUsage[fd.id] = { used, budget: fd.ioBudget, demand };
      if (demand > fd.ioBudget) overloadedDomains.push(fd.id);
    }

    rounds.push({
      round,
      scheduled: scheduled.map(({ comp, score }) => ({
        componentId: comp.id,
        objectId: comp.objectId,
        faultDomain: comp.faultDomain,
        priority: score,
        progressAfter: comp.progress,
      })),
      deferred: deferred.map((comp) => ({
        componentId: comp.id,
        objectId: comp.objectId,
        faultDomain: comp.faultDomain,
        reason: `fault domain ${comp.faultDomain} I/O budget exhausted`,
      })),
      pausedObjects: [...objects.values()].filter((o) => o.paused).map((o) => o.id),
      domainUsage,
      overloadedDomains,
    });

    refreshObjectState(objects, components);
    const allDone = [...objects.values()].every((o) => o.completed);
    const hasFutureEvents = eventCursor < events.length;
    if (allDone && !hasFutureEvents) break;
  }

  refreshObjectState(objects, components);
  for (const obj of objects.values()) {
    if (obj.completed && !completionOrder.includes(obj.id)) {
      completionOrder.push(obj.id);
    }
  }

  const cleanup = computeSafeCleanup(state);

  const remainingRisk = {
    degradedObjects: [...objects.values()].filter((o) => o.degraded && !o.completed).map((o) => o.id),
    pausedObjects: [...objects.values()].filter((o) => o.paused).map((o) => o.id),
    pendingComponents: [...components.values()]
      .filter(componentNeedsResync)
      .map((c) => c.id),
    overloadedDomains: [
      ...new Set(rounds.flatMap((r) => r.overloadedDomains)),
    ],
    staleBytesRemaining: [...staleComponents.values()]
      .filter((s) => !cleanup.safe.includes(s.id))
      .reduce((sum, s) => sum + s.sizeBytes, 0),
  };

  const rebuildOrder = [...firstScheduledRound.entries()]
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
    .map(([objectId]) => objectId);

  return {
    rounds,
    rebuildOrder,
    completionOrder,
    remainingRisk,
    safeCleanup: cleanup.safe,
    blockedCleanup: cleanup.blocked,
    eventLog,
  };
}
