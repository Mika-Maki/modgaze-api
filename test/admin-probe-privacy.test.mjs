import test from 'node:test';
import assert from 'node:assert/strict';
import { createGroupTest, createRouterTest } from '../src/admin-probe.mjs';
import { discoverUpstreamModels } from '../src/admin-discovery.mjs';
import { extractSystemPrompt } from '../src/request-audit.mjs';

// Version, timestamp, IV, dummy ciphertext and dummy MAC; this is not a credential.
const frame = Buffer.alloc(73, 0x42);
frame[0] = 0x80;
frame.writeBigUInt64BE(1700000000n, 1);
const token = frame.toString('base64url') + '==';
const group = { id: 'g', upstreamApiKey: 'probe-test-key', routes: {chat: {baseURL:'https://probe.invalid/v1'}} };
const store = { readVersioned: async () => ({raw:{groups:[group]},resolved:{groups:[group]}}) };

test('direct upstream and loopback probe previews filter complete JSON before taking a snippet', async t => {
  const payload = {data:[{id:'plain'}], nested: {'x-codex-turn-state':'private-turn', note:'prefix ' + token}, key:group.upstreamApiKey};
  t.mock.method(globalThis, 'fetch', async () => Response.json(payload, {headers:{'content-type':'application/json; private=private-turn'}}));
  for (const result of [await createGroupTest({store})({id:'g'}), await createRouterTest({routerPort:()=>1234})({key:group.upstreamApiKey})]) {
    assert.equal(result.ok, true);
    if (Object.hasOwn(result, 'contentType')) assert.equal(result.contentType, 'application/json');
    assert.deepEqual(JSON.parse(result.snippet).data, payload.data);
    assert.doesNotMatch(result.snippet, /private-turn|x-codex-turn-state|gAAAAAB|probe-test-key/);
    if (result.models) assert.deepEqual(result.models, ['plain']);
  }
});

test('truncated and non-JSON upstream probe bodies have no raw preview', async t => {
  const inputs = ['data: private diagnostic details', JSON.stringify({note: 'private'.repeat(45000)})];
  t.mock.method(globalThis, 'fetch', async () => new Response(inputs.shift()));
  for (let n=0; n<2; n++) assert.equal((await createGroupTest({store})({id:'g'})).snippet, '');
});

test('audit masks tokens before truncation and discovery does not return them as model IDs', async () => {
  const system = extractSystemPrompt({instructions: 'retain ' + token + ' tail'}, 'responses');
  assert.match(system, /^retain .* tail$/);
  assert.doesNotMatch(system, /gAAAAAB/);
  const result = await discoverUpstreamModels({baseURL:'https://probe.invalid/v1', upstreamApiKey:group.upstreamApiKey, protocols:['chat']}, {
    fetchImpl: async () => Response.json({data:[{id:token}, {id:'ordinary', display_name:token}]}),
  });
  assert.deepEqual(result.models.map(m=>m.id), ['ordinary']);
  assert.doesNotMatch(JSON.stringify(result), /gAAAAAB/);
});
