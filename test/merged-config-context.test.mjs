import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRoute, normalizeUpstreams, normalizeModel, sanitizeGroup } from '../src/admin-store.mjs';
import { validateConfig } from '../src/config.mjs';
import { availableRoutes } from '../src/merged-group.mjs';

const pool = () => [{ id: 'a', protocol: 'chat', baseURL: 'http://127.0.0.1:1', apiKeys: ['fake-key-a'], project: 'proj-a', organization: 'org-a' }];
const merged = () => ({ id: 'merged', type: 'merged', virtualApiKeys: ['fake-client'], upstreams: pool(), models: [{ id: 'model' }] });

test('pool and standard route context can be created, preserved, edited and explicitly cleared', () => {
  const first = normalizeUpstreams(pool());
  assert.equal(first[0].project, 'proj-a');
  assert.equal(first[0].organization, 'org-a');
  assert.deepEqual(normalizeUpstreams([{ id: 'a' }], first), first);
  const edited = normalizeUpstreams([{ id: 'a', project: 'proj-b', organization: 'org-b' }], first);
  assert.equal(edited[0].project, 'proj-b');
  assert.equal(edited[0].organization, 'org-b');
  const cleared = normalizeUpstreams([{ id: 'a', project: null, organization: '' }], edited);
  assert.equal(Object.hasOwn(cleared[0], 'project'), false);
  assert.equal(Object.hasOwn(cleared[0], 'organization'), false);
  assert.equal(first[0].project, 'proj-a', 'normalization must not mutate prior config');
  const route = normalizeRoute({ baseURL: 'http://127.0.0.1:1', project: 'proj-a', organization: 'org-a' });
  assert.equal(normalizeRoute({ project: 'proj-b' }, route).organization, 'org-a');
  assert.equal(Object.hasOwn(normalizeRoute({ project: '', organization: null }, route), 'project'), false);
});

test('pool and ordinary route context reject invalid header values before saving', () => {
  for (const field of ['project', 'organization']) {
    for (const value of ['has space', 'line\r\nbreak', '\t', '非ASCII', 'x'.repeat(257), {}, 12]) {
      assert.throws(() => normalizeUpstreams([{ ...pool()[0], [field]: value }]), { status: 400 });
      assert.throws(() => normalizeRoute({ baseURL: 'http://127.0.0.1:1', [field]: value }), { status: 400 });
    }
  }
});

test('sanitized pool, group route and model route retain editable project/organization context', () => {
  const group = merged();
  const view = sanitizeGroup(group, group);
  assert.equal(view.upstreams[0].project, 'proj-a');
  assert.equal(view.upstreams[0].organization, 'org-a');
  assert.ok(!JSON.stringify(view.upstreams).includes('fake-key-a'));
  const ordinary = { id: 'standard', upstreamApiKey: 'fake-upstream', virtualApiKeys: ['fake-client'], routes: { chat: { baseURL: 'http://127.0.0.1:1', project: 'proj-group', organization: 'org-group' } }, models: [{ id: 'model', routes: { chat: { baseURL: 'http://127.0.0.1:2', project: 'proj-model', organization: 'org-model' } } }] };
  const normalView = sanitizeGroup(ordinary, ordinary);
  assert.equal(normalView.routes.chat.project, 'proj-group');
  assert.equal(normalView.routes.chat.organization, 'org-group');
  assert.equal(normalView.models[0].routes.chat.project, 'proj-model');
  assert.equal(normalView.models[0].routes.chat.organization, 'org-model');
});

test('raw null pool binding and API-cleared binding both select the full pool', () => {
  for (const upstreamIds of [undefined, null, []]) {
    const group = merged();
    group.models[0].upstreamIds = upstreamIds;
    const { compiled } = validateConfig({ groups: [group] });
    assert.equal(availableRoutes(compiled.groups[0].models[0], compiled.groups[0], 'chat').length, 1);
  }
  const model = normalizeModel({ upstreamIds: null }, { id: 'model', upstreamIds: ['a'] });
  assert.equal(Object.hasOwn(model, 'upstreamIds'), false);
  for (const upstreamIds of ['', {}, 0, [null], ['missing']]) {
    const group = merged();
    group.models[0].upstreamIds = upstreamIds;
    assert.throws(() => validateConfig({ groups: [group] }));
  }
});
