import { Transform } from 'node:stream';
import { publicInstructions } from './model-system-prompt.mjs';
import { StringDecoder } from 'node:string_decoder';

const prefix = 'gAAAAA';
// A Fernet envelope has at least 73 bytes (98 unpadded base64url characters).
const envelope = /gAAAAA[A-Za-z0-9_-]{92,}={0,2}/g;
export const redactFernet = text => text.replace(envelope, '[REDACTED]');
const privateType = type => type === 'codex.rate_limits' || type === 'codex.response.metadata';
const suspect = /codex|encrypted_content|encrypted_function_args|plan_type|gAAAAA|\\u/i;
const omitted = Symbol('omitted');
const encryptedItems = new Set(['message', 'reasoning', 'compaction', 'agent_message']);
const responseEvents = new Set(['response.created', 'response.in_progress', 'response.completed',
  'response.failed', 'response.incomplete', 'response.queued', 'response.cancelled']);

// Only protocol slots may carry opaque payloads. A similarly named field in
// metadata, an error or assistant text must not acquire this exemption. The
// parsed shape supplies discriminators even when they follow the payload.
function payloadSlot(slot, node, key) {
  if (slot === 'opaque') return 'opaque';
  if (slot === 'anthropic-parts') return 'anthropic-part';
  if (slot === 'items') return 'item';
  if (slot === 'parts') return 'part';
  if (!node || typeof node !== 'object' || Array.isArray(node)) return '';
  if (slot === 'anthropic-root' || slot === 'anthropic-message') {
    if (node.type === 'message' && node.role === 'assistant' && key === 'content') return 'anthropic-parts';
    if (slot === 'anthropic-root') {
      if (node.type === 'message_start' && key === 'message') return 'anthropic-message';
      if (node.type === 'content_block_start' && key === 'content_block') return 'anthropic-part';
      if (node.type === 'content_block_delta' && key === 'delta') return 'anthropic-delta';
    }
    return '';
  }
  if (slot === 'anthropic-part' && (
    (node.type === 'thinking' && key === 'signature') ||
    (node.type === 'redacted_thinking' && key === 'data') ||
    (['tool_use','server_tool_use'].includes(node.type) && key === 'input'))) return 'opaque';
  if (slot === 'anthropic-delta' && ((node.type === 'signature_delta' && key === 'signature') ||
    (node.type === 'input_json_delta' && key === 'partial_json'))) return 'opaque';
  const type = node.type;
  if (slot === 'root' || slot === 'response') {
    if (key === 'output' && Array.isArray(node.output) && !type &&
        (!node.object || ['response', 'response.compaction'].includes(node.object))) return 'items';
    if (key === 'data' && node.object === 'list' && Array.isArray(node.data)) return 'items';
  }
  if (slot === 'root') {
    if (key === 'response' && responseEvents.has(type)) return 'response';
    if (key === 'item' && ['response.output_item.added', 'response.output_item.done'].includes(type)) return 'item';
    if (key === 'part' && ['response.content_part.added', 'response.content_part.done'].includes(type)) return 'part';
    if (typeof node[key] === 'string' && (
      (type === 'response.function_call_arguments.delta' && key === 'delta') ||
      (type === 'response.function_call_arguments.done' && key === 'arguments') ||
      (type === 'response.custom_tool_call_input.delta' && key === 'delta') ||
      (type === 'response.custom_tool_call_input.done' && key === 'input'))) return 'opaque';
  }
  if (slot === 'root' || slot === 'item') {
    if (typeof node[key] === 'string' && (
      (type === 'function_call' && key === 'arguments') ||
      (type === 'custom_tool_call' && key === 'input') ||
      (encryptedItems.has(type) && key === 'encrypted_content'))) return 'opaque';
    if (['function_call', 'custom_tool_call'].includes(type) && key === 'encrypted_function_args' &&
        Array.isArray(node[key]) && node[key].every(v => typeof v === 'string')) return 'opaque';
    if (['message', 'agent_message'].includes(type) && key === 'content' && Array.isArray(node.content)) return 'parts';
  }
  if (slot === 'part' && type === 'encrypted_content' && key === 'encrypted_content' && typeof node[key] === 'string') return 'opaque';
  return '';
}

// Preserve the wire spelling of retained scalars, including large numbers and
// duplicate keys. Inspect every member, even one shadowed by a later duplicate.
export function cleanResponseJSON(source, instructionsEcho, { preserveProtocolPayloads = false, protocol = 'responses' } = {}) {
  const parsed = JSON.parse(source); // Invalid input is never used as a fallback.
  if (!instructionsEcho && !suspect.test(source)) return source;
  const tokens = /"(?:[^"\\]|\\.)*"|[^\s{},:\[\]"]+|[{},:\[\]]/gy;
  let at = 0;
  function take() {
    while (/^[ \r\n\t]$/.test(source[at] ?? '')) at++;
    tokens.lastIndex = at;
    const match = tokens.exec(source);
    if (!match) throw Error('Invalid upstream JSON token');
    at = tokens.lastIndex;
    return match[0];
  }
  function read(first, parent, depth, shape, slot) {
    if (depth > 256) throw Error('Upstream JSON nesting limit');
    if (first !== '{' && first !== '[') {
      if (!first.startsWith('"') || slot === 'opaque') return first;
      const value = JSON.parse(first), clean = redactFernet(value);
      return clean === value ? first : JSON.stringify(clean);
    }
    const start = at - 1, object = first === '{', end = object ? '}' : ']';
    let next = take(), changed = false, internal = false, runStart = -1, runEnd, index = 0;
    const parts = [];
    // Retain each unchanged run as one source slice, even if it contains a million numbers.
    function finishRun() {
      if (runStart !== -1) parts.push(source.slice(runStart,runEnd));
      runStart = -1;
    }
    while (next !== end) {
      const memberStart = at - next.length;
      let key = '', keyToken = '', before = next;
      if (object) { keyToken = next; key = JSON.parse(next); take(); before = take(); }
      const valueStart = at - before.length;
      if (key === 'type' && before.startsWith('"') && privateType(JSON.parse(before))) internal = true;
      const name = key.toLowerCase();
      const childKey = object ? key : index++;
      let value = read(before, parent === 'codex' && name === 'response' ? 'codex.response' : name, depth + 1,
        shape?.[childKey], payloadSlot(slot, shape, childKey));
      if (instructionsEcho && name === 'instructions' && (depth === 0 || (depth === 1 && parent === 'response'))) {
        const caller = publicInstructions(before.startsWith('"') ? JSON.parse(before) : null, instructionsEcho);
        value = JSON.stringify(caller === null ? null : redactFernet(caller));
      }
      const privateKey = privateType(name) || name.startsWith('x-codex-') ||
        (parent === 'codex' && name === 'rate_limits') || (parent === 'codex.response' && name === 'metadata') ||
        ((depth === 0 || parent === 'metadata' || parent === 'headers') && name === 'plan_type') ||
        (['encrypted_content','encrypted_function_args'].includes(name) && before.startsWith('"') && value !== before);
      if (value === omitted || privateKey) { changed = true; finishRun(); }
      else {
        const keyClean = redactFernet(key);
        if (key !== keyClean || value !== source.slice(valueStart,at)) {
          changed = true; finishRun();
          parts.push((object ? (key === keyClean ? keyToken : JSON.stringify(keyClean)) + ':' : '') + value);
        } else { if (runStart === -1) runStart = memberStart; runEnd = at; }
      }
      next = take();
      if (next === ',') next = take();
    }
    if (slot === 'opaque') return source.slice(start,at);
    if (internal) return omitted;
    if (!changed) return source.slice(start,at);
    finishRun(); return first + parts.join(',') + end;
  }
  const first = take(), start = at - first.length, clean = read(first,'',0,parsed,preserveProtocolPayloads ? (protocol === 'messages' ? 'anthropic-root' : 'root') : '');
  return clean === omitted ? null : source.slice(0,start) + clean + source.slice(at);
}

const mediaType = contentType => contentType.split(';',1)[0].trim().toLowerCase();
export function responsePrivacyStream(contentType, maxBytes, instructionsEcho, options) {
  const type = mediaType(contentType);
  const sse = type === 'text/event-stream';
  if (!sse && !/^application\/(?:[a-z0-9.+-]+\+)?json$/.test(type)) return null;
  const decoder = new StringDecoder('utf8');
  let chunks = [], bytes = 0, pendingCR = false, currentLine = false, initial = true;
  function append(text) {
    if (!text) return;
    bytes += Buffer.byteLength(text);
    if (bytes > maxBytes) throw Error('Upstream privacy inspection limit');
    chunks.push(text);
  }
  function emit(self) {
    const frame = chunks.join(''); chunks = []; bytes = 0;
    if (!frame) return;
    if (!sse) { const result = (instructionsEcho || suspect.test(frame)) ? cleanResponseJSON(frame, instructionsEcho, options) : frame; self.push(result ?? '{}'); return; }
    const lines = frame.split(/\r\n|[\r\n]/), fields = [], data = [];
    let fieldsChanged = false;
    for (const line of lines) {
      const colon = line.indexOf(':'), key = colon < 0 ? line : line.slice(0,colon);
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /,'');
      if (key === 'event' && privateType(value)) return;
      if (key === 'data') data.push(value); else if (line) {
        const clean = redactFernet(line);
        fieldsChanged ||= clean !== line; fields.push(clean);
      }
    }
    const raw = data.join('\n');
    // Non-JSON keepalives and [DONE] are legal SSE payloads. Never echo a
    // malformed metadata-looking payload, even if it has no event header.
    let clean = raw;
    if (raw !== '[DONE]' && (instructionsEcho || suspect.test(raw)) && raw.trimStart().match(/^[{["-]/)) {
      try { clean = cleanResponseJSON(raw, instructionsEcho, options); } catch { return; }
    } else clean = redactFernet(raw);
    if (clean === null) return;
    if (raw === clean && !fieldsChanged) { self.push(frame); return true; }
    if (data.length) for (const line of clean.split('\n')) fields.push('data: ' + line);
    self.push(fields.join('\n') + '\n\n');
  }
  function accept(self, text) {
    if (!sse) { append(text); return; }
    if (initial && text) { initial = false; if (text.startsWith('\uFEFF')) text = text.slice(1); }
    // Process complete lines in-place. A CR split from its LF represents one
    // line ending. Forward its LF only if the original frame was retained.
    let start = 0;
    if (pendingCR && text) {
      if (text[0] === '\n') { start++; if (pendingCR === 'append') append('\n'); else if (pendingCR === 'raw') self.push('\n'); }
      pendingCR = false;
    }
    for (let i=start; i<text.length; i++) {
      if (text[i] !== '\r' && text[i] !== '\n') continue;
      const blank = i === start && !currentLine;
      if (text[i] === '\r') { if (text[i+1] === '\n') i++; else if (i+1 === text.length) pendingCR = 'append'; }
      append(text.slice(start,i+1)); start = i+1; currentLine = false;
      if (blank) { const raw = emit(self); if (pendingCR) pendingCR = raw ? 'raw' : 'discard'; }
    }
    if (start < text.length) { currentLine = true; append(text.slice(start)); }
  }
  return new Transform({transform(chunk, _, cb) { try { accept(this,decoder.write(chunk)); cb(); } catch { cb(Error('Invalid upstream response')); } },
    flush(cb) { try { accept(this,decoder.end()); emit(this); cb(); } catch { cb(Error('Invalid upstream response')); } }});
}

// Plain-text errors sometimes echo an envelope. Hold only a candidate prefix
// and the first 98 bytes; once confirmed, drop its remaining alphabet bytes.
export function fernetTextStream() {
  let pending = '', masking = false, padding = 0;
  function scan(chunk, final) {
    const input = pending + chunk; pending = '';
    let at = 0, output = '';
    while (at < input.length) {
      if (masking) {
        if (!padding) while (at < input.length && /[A-Za-z0-9_-]/.test(input[at])) at++;
        while (padding < 2 && input[at] === '=') { at++; padding++; }
        if (at === input.length && padding < 2) break;
        masking = false;
      }
      const start = input.indexOf(prefix,at);
      if (start < 0) {
        let tail = 0;
        if (!final) for (let n = Math.min(prefix.length - 1,input.length-at); n > 0; n--) {
          if (input.endsWith(prefix.slice(0,n))) { tail = n; break; }
        }
        output += input.slice(at,input.length-tail); pending = input.slice(input.length-tail); break;
      }
      output += input.slice(at,start); at = start + prefix.length;
      while (at < start + 98 && at < input.length && /[A-Za-z0-9_-]/.test(input[at])) at++;
      if (at === start + 98) { output += '[REDACTED]'; masking = true; padding = 0; }
      else if (at === input.length && !final) { pending = input.slice(start); break; }
      else output += input.slice(start,at);
    }
    return Buffer.from(output,'latin1');
  }
  return new Transform({ transform(chunk, _, cb) { cb(null,scan(chunk.toString('latin1'),false)); }, flush(cb) { cb(null,scan('',true)); } });
}
