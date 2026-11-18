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

// Preserve the wire spelling of retained scalars, including large numbers and
// duplicate keys. Inspect every member, even one shadowed by a later duplicate.
export function cleanResponseJSON(source, instructionsEcho) {
  JSON.parse(source); // Invalid input is never used as a fallback.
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
  function read(first, parent, depth) {
    if (depth > 256) throw Error('Upstream JSON nesting limit');
    if (first !== '{' && first !== '[') {
      if (!first.startsWith('"')) return first;
      const value = JSON.parse(first), clean = redactFernet(value);
      return clean === value ? first : JSON.stringify(clean);
    }
    const start = at - 1, object = first === '{', end = object ? '}' : ']';
    let next = take(), changed = false, internal = false, runStart = -1, runEnd;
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
      let value = read(before, parent === 'codex' && name === 'response' ? 'codex.response' : name, depth + 1);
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
    if (internal) return omitted;
    if (!changed) return source.slice(start,at);
    finishRun(); return first + parts.join(',') + end;
  }
  const first = take(), start = at - first.length, clean = read(first,'',0);
  return clean === omitted ? null : source.slice(0,start) + clean + source.slice(at);
}

const mediaType = contentType => contentType.split(';',1)[0].trim().toLowerCase();
export function responsePrivacyStream(contentType, maxBytes, instructionsEcho) {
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
    if (!sse) { const result = (instructionsEcho || suspect.test(frame)) ? cleanResponseJSON(frame, instructionsEcho) : frame; self.push(result ?? '{}'); return; }
    const lines = frame.split(/\r\n|[\r\n]/), fields = [], data = [];
    for (const line of lines) {
      const colon = line.indexOf(':'), key = colon < 0 ? line : line.slice(0,colon);
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /,'');
      if (key === 'event' && privateType(value)) return;
      if (key === 'data') data.push(value); else if (line) fields.push(redactFernet(line));
    }
    const raw = data.join('\n');
    // Non-JSON keepalives and [DONE] are legal SSE payloads. Never echo a
    // malformed metadata-looking payload, even if it has no event header.
    let clean = raw;
    if ((instructionsEcho || suspect.test(raw)) && raw.trimStart().match(/^[{["-]/)) {
      try { clean = cleanResponseJSON(raw, instructionsEcho); } catch { return; }
    } else clean = redactFernet(raw);
    if (clean === null) return;
    if (raw === clean && redactFernet(frame) === frame) { self.push(frame); return true; }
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
