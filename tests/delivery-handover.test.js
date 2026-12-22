'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { waitForLegacyDelivery, tryClaimDelivery } = require('../scripts/shared/delivery-handover');

const observing = (...states) => {
  let index = 0;
  return { observeResource: () => ({ state: states[Math.min(index++, states.length - 1)] }) };
};

test('古い配送側の endpoint が無くなるまで待つ', () => {
  const slept = [];
  const result = waitForLegacyDelivery({
    workspace: 'w', liveness: observing('alive', 'alive', 'dead'), sleep: (ms) => slept.push(ms),
  });
  assert.equal(result, 'gone');
  assert.equal(slept.length, 2);
});

test('期限内に終了しなければ timeout を返し、判定できなければ待たない', () => {
  let now = 0;
  assert.equal(waitForLegacyDelivery({
    workspace: 'w', liveness: observing('alive'), sleep: () => { now += 1000; }, now: () => now, deadlineMs: 3000,
  }), 'timeout');
  assert.equal(waitForLegacyDelivery({
    workspace: 'w', liveness: observing('unknown'), sleep: () => assert.fail('待たない'),
  }), 'unknown');
});

for (const state of ['alive', 'unknown']) {
  test(`古い配送側が ${state} の間は配送を確保しない`, () => {
    const liveness = {
      ...observing(state),
      claim: () => assert.fail('確保してはならない'),
    };
    assert.equal(tryClaimDelivery({ workspace: 'w', liveness, legacyPidsFn: () => [] }).claimed, false);
  });
}

test('改名前の inbox-supervisor.js が動いていれば配送を確保しない', () => {
  const liveness = { ...observing('dead'), claim: () => assert.fail('確保してはならない') };
  const result = tryClaimDelivery({ workspace: 'w', liveness, legacyPidsFn: () => [77] });
  assert.equal(result.claimed, false);
  assert.equal(result.pid, 77);
});
