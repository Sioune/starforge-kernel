import assert from 'node:assert/strict';

const delay = ms => new Promise(done => setTimeout(done, ms));

/** The replay worker remains responsive until its parent drains any health read. */
export function waitForFinalAuditPermission(channel, timeoutMs = 15000) {
  assert.equal(typeof channel.send, 'function');
  return new Promise((resolve, reject) => {
    const finish = error => {
      clearTimeout(timer); channel.off('message', receive); channel.off('disconnect', disconnected);
      if (error) reject(error); else resolve();
    };
    const receive = message => { if (message?.type === 'replay-audit-observed') finish(); };
    const disconnected = () => finish(new Error('Private audit parent disconnected'));
    const timer = setTimeout(() => finish(new Error('Private audit permission timed out')), timeoutMs);
    channel.on('message', receive); channel.once('disconnect', disconnected);
    try { channel.send({ type: 'replay-audit-ready' }); } catch (error) { finish(error); }
  });
}

/** One existing replay deadline covers ticks and final preservation auditing.
 * Health retains its own strict timeout during ticks. It is never requested
 * while the worker performs its explicitly acknowledged synchronous audit. */
export async function observeReplayUntilDone({ state, readHealth, acknowledgeAudit, deadline, wait = delay, now = Date.now }) {
  while (!state.done) {
    assert(!state.exitObserved && now() < deadline, 'Private replay did not finish');
    if (state.auditReady) {
      if (!state.auditAcknowledged) {
        // A preceding readHealth has already resolved before this branch.
        acknowledgeAudit(); state.auditAcknowledged = true;
      }
      await wait(20);
    } else {
      await readHealth();
      await wait(100);
    }
  }
  assert(now() < deadline, 'Private replay did not finish before its original deadline');
  assert(state.auditReady && state.auditAcknowledged, 'Private preservation audit was not acknowledged');
}

/** Admission proves only a quiet captured input, never permission to stop a host.
 * Every rejected capture is discarded before another natural observation. */
export async function captureNaturallyIdleSnapshot({ budgetMs, readLive, capture, readCaptured, discard,
  pollMs = 10000, wait = delay, now = Date.now, observed = () => {} }) {
  assert(Number.isSafeInteger(budgetMs) && budgetMs > 0);
  assert(Number.isSafeInteger(pollMs) && pollMs > 0 && pollMs <= 10000);
  const started = now(), deadline = started + budgetMs;
  let observations = 0, attempts = 0, rejectedCaptures = 0;
  const summary = admitted => ({ admitted, budgetMs, elapsedMs: now() - started, observations, attempts, rejectedCaptures });
  while (now() < deadline) {
    const live = await readLive(); observations++;
    if (live?.idle === true && now() < deadline) {
      const captured = await capture(live); attempts++;
      const quiet = captured?.valid === true && now() < deadline && (await readCaptured(captured))?.idle === true;
      if (quiet && now() < deadline) return { ...summary(true), captured };
      await discard(captured); rejectedCaptures++;
    }
    observed(summary(false));
    const remaining = deadline - now(); if (remaining > 0) await wait(Math.min(pollMs, remaining));
  }
  return summary(false);
}
