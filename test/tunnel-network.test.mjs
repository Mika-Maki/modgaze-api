import test from 'node:test';
import assert from 'node:assert/strict';
import { manageNetwork, ownsRule, ruleArguments } from '../scripts/tunnel-network.mjs';

const defaultRule = { priority: 31000, iif: 'lo', fwmark: '0', fwmask: '0xffff', table: '1031' };
const own = network => ({ priority: 11900, iif: 'lo', uid_start: 0, uid_end: 0,
  fwmark: '0', fwmask: '0xffff', dst: network, dstlen: 24, ipproto: 'tcp',
  dport: 7844, protocol: '242', target: 31000, action: 'goto', src: 'all' });
function fixture(rules = [defaultRule], routes = [{ dst: 'default', dev: 'rmnet_data4' }], failAdd = 0) {
  const calls = []; let additions = 0;
  return { calls, run(args) {
    calls.push(args);
    if (args[1] === '-j') return JSON.stringify(args[2] === 'rule' ? rules : routes);
    if (args[2] === 'add' && ++additions === failAdd) throw new Error('simulated netlink failure');
    return '';
  } };
}

test('default routing preserves VPN access and removes only stale owned bypass rules', () => {
  const previous = process.env.TUNNEL_ANDROID_BYPASS;
  delete process.env.TUNNEL_ANDROID_BYPASS;
  try {
    const fresh = fixture();
    manageNetwork('ensure', { uid: 0, run: fresh.run });
    assert.equal(fresh.calls.some(c => ['add', 'del'].includes(c[2])), false);
    const stale = fixture([defaultRule, own('198.41.192.0'), own('198.41.200.0'),
      { ...own('198.41.192.0'), protocol: '99' }]);
    manageNetwork('ensure', { uid: 0, run: stale.run });
    assert.equal(stale.calls.some(c => c[2] === 'add'), false);
    assert.deepEqual(stale.calls.filter(c => c[2] === 'del'),
      ['198.41.192.0/24', '198.41.200.0/24'].map(net => ['-4', 'rule', 'del', ...ruleArguments(net)]));
  } finally {
    if (previous === undefined) delete process.env.TUNNEL_ANDROID_BYPASS;
    else process.env.TUNNEL_ANDROID_BYPASS = previous;
  }
});

test('only two root TCP edge rules are installed, and existing rules are idempotent', () => {
  const first = fixture();
  manageNetwork('ensure', { uid: 0, mode: 'auto', run: first.run });
  assert.deepEqual(first.calls.filter(c => c[2] === 'add'),
    ['198.41.192.0/24', '198.41.200.0/24'].map(net => ['-4', 'rule', 'add', ...ruleArguments(net)]));
  const existing = fixture([defaultRule, own('198.41.192.0'), own('198.41.200.0')]);
  manageNetwork('ensure', { uid: 0, mode: 'auto', run: existing.run });
  assert.equal(existing.calls.some(c => c[2] === 'add'), false);
});

test('non-Android, VPN default routes and non-root do not change routing', () => {
  for (const state of [fixture([]), fixture([defaultRule], [{ dst: 'default', dev: 'tun0' }])]) {
    manageNetwork('ensure', { uid: 0, mode: 'auto', run: state.run });
    assert.equal(state.calls.some(c => ['add', 'del'].includes(c[2])), false);
  }
  const state = fixture();
  manageNetwork('ensure', { uid: 1000, mode: 'auto', run: state.run });
  assert.equal(state.calls.length, 0);
});

test('foreign priority collisions fail without mutation and failed install rolls back only additions', () => {
  const collision = fixture([defaultRule, { priority: 11900, table: '42' }]);
  assert.throws(() => manageNetwork('ensure', { uid: 0, mode: 'auto', run: collision.run }), /occupied/);
  assert.equal(collision.calls.some(c => ['add', 'del'].includes(c[2])), false);
  const state = fixture([defaultRule], undefined, 2);
  assert.throws(() => manageNetwork('ensure', { uid: 0, mode: 'auto', run: state.run }), /simulated/);
  assert.deepEqual(state.calls.filter(c => c[2] === 'del'),
    [['-4', 'rule', 'del', ...ruleArguments('198.41.192.0/24')]]);
});

test('remove and off only delete complete owned selectors', () => {
  const valid = own('198.41.192.0');
  const mixed = fixture([{ ...valid, oif: 'tun0' }, valid]);
  assert.throws(() => manageNetwork('remove', { uid: 0, run: mixed.run }), /Ambiguous/);
  assert.equal(mixed.calls.some(c => c[2] === 'del'), false);
  for (const foreign of [{ ...valid, protocol: '99' }, { ...valid, target: 32000 },
    { ...valid, oif: 'tun0' }, { ...valid, sport: 120 }, { ...valid, tos: 16 }, { ...valid, action: 'lookup' },
    { ...valid, dport: 443 }, { ...valid, uid_start: 1 }, { ...valid, src: '10.0.0.1' }]) {
    assert.equal(ownsRule(foreign), false);
  }
  for (const [action, mode] of [['remove', 'auto'], ['ensure', 'off']]) {
    const state = fixture([valid, { ...own('198.41.200.0'), protocol: '99' }]);
    manageNetwork(action, { uid: 0, mode, run: state.run });
    assert.deepEqual(state.calls.filter(c => c[2] === 'del'),
      [['-4', 'rule', 'del', ...ruleArguments('198.41.192.0/24')]]);
  }
});
