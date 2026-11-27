import assert from 'node:assert/strict';
import test from 'node:test';
import {text} from 'node:stream/consumers';
import {replyCompatibility} from '../src/reply-compat.mjs';

async function synthesize(doc) {
  const {transform} = replyCompatibility({protocol:'responses', model:{id:'test'}, contentType:'application/json', streamRequested:true});
  transform.end(JSON.stringify(doc));
  const wire = await text(transform);
  return wire.trimEnd().split('\n\n').map((frame, index) => {
    const [event, data] = frame.split('\n');
    assert.ok(data.startsWith('data: '));
    const payload = JSON.parse(data.slice(6));
    assert.equal(event, 'event: ' + payload.type);
    assert.equal(payload.sequence_number, index);
    return payload;
  });
}

const partial = {type:'message', id:'msg_1', role:'assistant', status:'incomplete', content:[{type:'output_text', text:'partial', annotations:[]}]};
const terminal = new Set(['response.completed', 'response.failed', 'response.incomplete', 'response.cancelled']);
for (const [status, fields] of [
  ['failed', {error:{code:'server_error', message:'upstream failed'}}],
  ['incomplete', {output:[partial], incomplete_details:{reason:'max_output_tokens'}}],
  ['cancelled', {}],
  ['completed', {}],
  [undefined, {}],
]) {
  test('synthetic SSE selects the terminal event for ' + (status ?? 'absent status'), async () => {
    const doc = {id:'resp_1', object:'response', output:[], ...(status ? {status} : {}), ...fields};
    const events = await synthesize(doc);
    assert.equal(events[0].type, 'response.created');
    assert.deepEqual(events.filter(e => terminal.has(e.type)), [events.at(-1)]);
    assert.equal(events.at(-1).type, 'response.' + (status ?? 'completed'));
    assert.deepEqual(events.at(-1).response, doc);
    if (status === 'incomplete') assert.deepEqual(events.filter(e => e.type === 'response.output_text.delta').map(e => e.delta), ['partial']);
  });
}

for (const status of ['queued', 'in_progress']) {
  test('synthetic SSE preserves a ' + status + ' snapshot without a terminal event', async () => {
    const doc = {id:'resp_1', object:'response', status, output:[]};
    const events = await synthesize(doc);
    assert.ok(!events.some(e => terminal.has(e.type)));
    assert.equal(events.at(-1).type, 'response.' + status);
    assert.deepEqual(events.at(-1).response, doc);
  });
}
