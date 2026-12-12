import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 512;
const reasoning = item => item?.type === 'reasoning' && Array.isArray(item.content) &&
  item.content.some(part => part?.type === 'reasoning_text' && typeof part.text === 'string' && part.text.length);
const thinking = part => part?.type === 'thinking' || part?.type === 'redacted_thinking';
const responseCall = item => ['function_call', 'custom_tool_call'].includes(item?.type) && id(item.call_id);
const callKey = (protocol, call) => protocol === 'responses'
  ? [call.type, call.call_id, call.name, call.arguments ?? call.input]
  : protocol === 'messages' ? [call.id, call.name, call.input]
  : [call.id, call.function?.name, call.function?.arguments];

const affinityError = () => Object.assign(new Error('Tool continuation has conflicting upstream bindings'), {status:409, type:'invalid_request_error'});
// Only the active tool-result tail pins a route. Old calls in a new user turn
// must not disable round-robin routing for independent work.
function activeCalls(protocol, body) {
  const ids = new Set(), calls = new Map();
  if (protocol === 'responses' && Array.isArray(body?.input)) {
    for (let i=body.input.length-1; i>=0; i--) {
      const item = body.input[i];
      if (['system','developer'].includes(item?.role)) continue;
      if (!['function_call_output','custom_tool_call_output'].includes(item?.type)) break;
      if (id(item.call_id)) ids.add(item.call_id);
    }
    if (!ids.size) return [];
    for (const item of body.input) if (responseCall(item)) calls.set(item.call_id, item);
  } else if (Array.isArray(body?.messages)) {
    if (protocol === 'chat') {
      for (let i=body.messages.length-1; i>=0; i--) {
        const message = body.messages[i];
        if (['system','developer'].includes(message?.role)) continue;
        if (message?.role !== 'tool') break;
        if (id(message.tool_call_id)) ids.add(message.tool_call_id);
      }
    } else if (protocol === 'messages') {
      const last = body.messages.at(-1);
      if (last?.role === 'user' && Array.isArray(last.content)) for (const part of last.content) {
        if (part?.type === 'tool_result' && id(part.tool_use_id)) ids.add(part.tool_use_id);
      }
    }
    if (!ids.size) return [];
    for (const message of body.messages) if (message?.role === 'assistant') {
      const tools = protocol === 'chat' ? message.tool_calls : message.content;
      if (Array.isArray(tools)) for (const tool of tools) {
        if (id(tool?.id) && (protocol === 'chat' || tool.type === 'tool_use')) calls.set(tool.id, tool);
      }
    }
  }
  return [...ids].map(id => calls.get(id)).filter(Boolean);
}

// This is a short-lived, process-local repair for clients which omit DeepSeek's
// reasoning on tool replay. Never fabricate reasoning or persist conversation
// bodies. The caller supplies an owner/model/credential/route-scoped digest.
export function needsReasoningReplay(model, route) {
  return /^deepseek(?:-|$)/i.test(model.upstreamModel ?? model.id) || new URL(route.baseURL).hostname === 'api.deepseek.com';
}

export function createReasoningReplay({maxEntries = 2048, maxBytes = 16 * 1024 * 1024, ttlMs = 3600000, now = Date.now} = {}) {
  for (const value of [maxEntries, maxBytes, ttlMs]) if (!Number.isSafeInteger(value) || value <= 0) throw Error('Invalid reasoning replay bounds');
  const entries = new Map();
  let bytes = 0;
  const remove = key => { const old = entries.get(key); if (old) {bytes -= old.bytes; entries.delete(key);} };
  function prune() {
    for (const [key, entry] of entries) {if (entry.expires > now()) break; remove(key);}
  }
  const keyFor = (scope, kind, identity) => hash([scope, kind, identity]);
  function put(scope, kind, identity, prepared) {
    prune();
    if (!prepared) return;
    const {value, size} = prepared;
    const key = keyFor(scope, kind, identity);
    remove(key);
    entries.set(key, {value, bytes:size, expires:now()+ttlMs}); bytes += size;
    while (entries.size > maxEntries || bytes > maxBytes) remove(entries.keys().next().value);
    return key;
  }
  function get(scope, kind, identity) {
    prune();
    return entries.get(keyFor(scope, kind, identity))?.value;
  }
  function remember(scope, protocol, doc, {affinityScope, rebindFrom} = {}) {
    // Parallel calls share an immutable snapshot. Account its full size per
    // entry conservatively, without copying a large thought for every call.
    const snapshots = new WeakMap();
    function save(kind, identity, value) {
      if (!snapshots.has(value)) {
        const size = Buffer.byteLength(JSON.stringify(value)) + 128;
        snapshots.set(value, size <= Math.min(maxBytes, 1024 * 1024) ? {value:structuredClone(value),size} : null);
      }
      const entryKey = put(scope, kind, identity, snapshots.get(value));
      if (entryKey && affinityScope && kind === protocol) {
        const previous = get(affinityScope, 'route:'+protocol, identity);
        const binding = previous && (previous.ambiguous || (previous.scope !== scope && previous.scope !== rebindFrom))
          ? {ambiguous:true} : {scope, entryKey};
        put(affinityScope, 'route:'+protocol, identity, {value:binding, size:256});
      }
    }
    if (protocol === 'responses' && Array.isArray(doc.output)) {
      let pending = [], hadCall = false;
      for (const item of doc.output) {
        if (reasoning(item)) {
          if (hadCall) {pending = []; hadCall = false;}
          pending.push(item);
          if (id(item.id)) save('reasoning', item.id, item);
        } else if (responseCall(item) && pending.length) {
          save(protocol, callKey(protocol, item), pending); hadCall = true;
        }
      }
    } else if (protocol === 'messages' && doc.type === 'message' && doc.role === 'assistant' && Array.isArray(doc.content)) {
      const parts = doc.content.filter(thinking);
      if (parts.length) for (const tool of doc.content) if (tool?.type === 'tool_use' && id(tool.id)) save(protocol, callKey(protocol, tool), parts);
    } else if (protocol === 'chat' && Array.isArray(doc.choices)) {
      for (const choice of doc.choices) {
        const message = choice?.message;
        if (message?.role !== 'assistant') continue;
        const fields = Object.fromEntries(['reasoning_content', 'reasoning_text'].filter(k => typeof message[k] === 'string' && message[k].length).map(k => [k,message[k]]));
        if (Object.keys(fields).length && Array.isArray(message.tool_calls)) for (const tool of message.tool_calls) if (id(tool?.id)) save(protocol, callKey(protocol, tool), fields);
      }
    }
  }
  // Cache wire sizes on the immutable snapshots. A repeated hit must charge
  // again, but need not re-serialize the cached payload to measure it.
  const wireSizes = new WeakMap();
  function fieldBytes(source, field) {
    let sizes = wireSizes.get(source);
    if (!sizes) { sizes = new Map(); wireSizes.set(source, sizes); }
    if (!sizes.has(field)) sizes.set(field, Buffer.byteLength(JSON.stringify(source[field])));
    return sizes.get(field);
  }
  function restore(scope, protocol, body, charge = () => {}) {
    function restoreField(target, source, field) {
      // Restored fields belong to existing, non-empty protocol objects.
      const overhead = Object.hasOwn(target, field)
        ? -Buffer.byteLength(JSON.stringify(target[field]))
        : Buffer.byteLength(JSON.stringify(field)) + 2;
      charge(overhead + fieldBytes(source, field));
      return {...target, [field]:structuredClone(source[field])};
    }
    if (protocol === 'responses' && Array.isArray(body.input)) {
      const seen = new Set(), insertedGroups = new WeakSet(), input = [];
      let explicitReasoning = false;
      for (let item of body.input) {
        if (item?.role === 'user' || ['function_call_output','custom_tool_call_output'].includes(item?.type)) explicitReasoning = false;
        if (item?.type === 'reasoning') {
          if (!reasoning(item) && !item.encrypted_content && id(item.id)) {
            const saved = get(scope, 'reasoning', item.id);
            if (saved) item = restoreField(item, saved, 'content');
          }
          seen.add(item.id ?? hash(item));
          explicitReasoning ||= reasoning(item) || Boolean(item.encrypted_content);
        } else if (responseCall(item) && !explicitReasoning) {
          const group = get(scope, protocol, callKey(protocol, item));
          if (group && !insertedGroups.has(group)) {
            for (const [index, saved] of group.entries()) {
              const identity = saved.id ?? hash(saved);
              if (!seen.has(identity)) {
                charge(fieldBytes(group, index) + 1);
                input.push(structuredClone(saved));
                seen.add(identity);
              }
            }
            insertedGroups.add(group);
          }
        }
        input.push(item);
      }
      return {...body, input};
    }
    if (!Array.isArray(body.messages)) return body;
    return {...body, messages:body.messages.map(message => {
      if (message?.role !== 'assistant') return message;
      if (protocol === 'messages' && Array.isArray(message.content)) {
        const tool = message.content.find(part => part?.type === 'tool_use' && id(part.id));
        const saved = tool && get(scope, protocol, callKey(protocol, tool));
        if (!saved) return message;
        if (!message.content.some(thinking)) {
          for (let i = 0; i < saved.length; i++) charge(fieldBytes(saved, i) + 1);
          return {...message, content:[...structuredClone(saved), ...message.content]};
        }
        return {...message, content:message.content.map(part => {
          if (part?.type !== 'thinking' || part.signature) return part;
          const original = saved.find(candidate => candidate.type === 'thinking' && candidate.thinking === part.thinking);
          return original?.signature ? restoreField(part, original, 'signature') : part;
        })};
      }
      if (protocol === 'chat' && Array.isArray(message.tool_calls)) {
        const tool = message.tool_calls.find(tool => id(tool?.id));
        const saved = tool && get(scope, protocol, callKey(protocol, tool));
        if (saved) {
          let result = message;
          for (const key of Object.keys(saved)) {
            if (message[key] == null || message[key] === '') result = restoreField(result, saved, key);
          }
          return result;
        }
      }
      return message;
    })};
  }
  function route(affinityScope, protocol, body) {
    let selected;
    for (const call of activeCalls(protocol, body)) {
      const binding = get(affinityScope, 'route:'+protocol, callKey(protocol, call));
      if (!binding) continue;
      if (binding.ambiguous) throw affinityError();
      // A route index is not authority to recover an expired/evicted payload.
      if (!entries.has(binding.entryKey)) continue;
      if (selected && selected !== binding.scope) throw affinityError();
      selected = binding.scope;
    }
    return selected;
  }
  function adopt(scope, protocol, body, options) {
    if (protocol === 'responses' && Array.isArray(body.input)) {
      let output=[];
      const flush=()=>{if(output.length)remember(scope,protocol,{output},options);output=[];};
      for(const item of body.input) {
        if(item?.role==='user' || ['function_call_output','custom_tool_call_output'].includes(item?.type))flush();
        else output.push(item);
      }
      flush();
    } else if(Array.isArray(body.messages)) for(const message of body.messages) if(message?.role==='assistant') {
      remember(scope,protocol,protocol==='chat'?{choices:[{message}]}:{...message,type:'message'},options);
    }
  }
  return {remember, restore, route, adopt, observe:(scope, protocol, contentType, options) => observer(protocol, contentType, doc => remember(scope, protocol, doc, options)),
    get size() {prune(); return entries.size;}, get bytes() {prune(); return bytes;}};
}

// Observe complete successful replies without rewriting the wire. Capture is
// bounded separately from the relay limit and fails open on unsupported data.
function observer(protocol, contentType, complete) {
  const media = contentType.split(';')[0].trim().toLowerCase(), sse = media === 'text/event-stream';
  if (!sse && !/^application\/(?:[a-z0-9.+-]+\+)?json$/.test(media)) return null;
  const decoder = new StringDecoder('utf8'), limit = 2 * 1024 * 1024;
  let source = '', line = '', data = [], afterCR = false, size = 0, disabled = false, terminal = false;
  let output = [], blocks = [], choices = new Map();
  function event(value) {
    if (!object(value) || terminal) return;
    if (value.error || value.type === 'error' || value.type === 'response.failed') {disabled = true; return;}
    if (protocol === 'responses') {
      if (value.type === 'response.output_item.done' && Number.isSafeInteger(value.output_index) && value.output_index >= 0 && value.output_index < 4096) output[value.output_index] = value.item;
      if (['response.completed','response.incomplete'].includes(value.type)) {
        const doc = value.response;
        if (doc && !doc.error && (!doc.status || ['completed','incomplete'].includes(doc.status))) {
          complete({...doc, output:Array.isArray(doc.output) && doc.output.length ? doc.output : output.filter(Boolean)}); terminal = true;
        }
      }
    } else if (protocol === 'messages') {
      const i = value.index;
      if (Number.isSafeInteger(i) && i >= 0 && i < 4096) {
        if (value.type === 'content_block_start') blocks[i] = {...value.content_block};
        const block = blocks[i], delta = value.delta;
        if (block && value.type === 'content_block_delta' && delta) {
          const field = {thinking_delta:'thinking', signature_delta:'signature', text_delta:'text'}[delta.type];
          if (field && typeof delta[field] === 'string') block[field] = (block[field] ?? '') + delta[field];
          if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') block.partial = (block.partial ?? '') + delta.partial_json;
        }
        if (block && value.type === 'content_block_stop' && block.partial !== undefined) {block.input = JSON.parse(block.partial); delete block.partial;}
      }
      if (value.type === 'message_stop') {complete({type:'message',role:'assistant',content:blocks.filter(Boolean)}); terminal = true;}
    } else if (protocol === 'chat' && Array.isArray(value.choices)) {
      for (const choice of value.choices) {
        if (!Number.isSafeInteger(choice?.index) || choice.index < 0 || choice.index > 128) continue;
        let message = choices.get(choice.index);
        if (!message) {message = {role:'assistant',tool_calls:[]}; choices.set(choice.index,message);}
        const delta = choice.delta ?? choice.message;
        if (delta) {
          for (const field of ['reasoning_content','reasoning_text']) if (typeof delta[field] === 'string') message[field] = (message[field] ?? '') + delta[field];
          if (Array.isArray(delta.tool_calls)) for (const [index, tool] of delta.tool_calls.entries()) {
            const i = tool.index ?? index;
            if (!Number.isSafeInteger(i) || i < 0 || i > 4096) continue;
            const target = message.tool_calls[i] ??= {type:'function',function:{name:'',arguments:''}};
            if (tool.id) target.id = tool.id;
            for (const key of ['name','arguments']) if (typeof tool.function?.[key] === 'string') target.function[key] += tool.function[key];
          }
        }
        if (choice.finish_reason) {complete({choices:[{message:{...message,tool_calls:message.tool_calls.filter(Boolean)}}]}); choices.delete(choice.index);}
      }
    }
  }
  function finishLine() {
    if (line === '') {
      if (data.length) {const raw = data.join('\n'); data = []; if (raw !== '[DONE]') event(JSON.parse(raw));}
    } else if (line === 'data' || line.startsWith('data:')) data.push(line.slice(5).replace(/^ /,''));
    line = '';
  }
  function feed(text) {
    if (!sse) {source += text; return;}
    for (const char of text) {
      if (afterCR) {afterCR = false; if (char === '\n') continue;}
      if (char === '\r' || char === '\n') {finishLine(); afterCR = char === '\r';}
      else line += char;
    }
  }
  return new Transform({transform(chunk, _, callback) {
    try {
      size += chunk.length;
      if (size > limit) disabled = true;
      if (!disabled) feed(decoder.write(chunk));
    } catch {disabled = true;}
    if (disabled) {source = ''; line = ''; data = []; output = []; blocks = []; choices.clear();}
    callback(null, chunk);
  }, flush(callback) {
    try {
      if (!disabled) {
        feed(decoder.end());
        if (!sse) {const doc = JSON.parse(source); if (!doc.error && (!doc.status || ['completed','incomplete'].includes(doc.status))) complete(doc);}
        else {if (line) finishLine(); finishLine();}
      }
    } catch { /* An observation must never break a native response. */ }
    callback();
  }});
}
