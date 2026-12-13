import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { terminalChatUsage } from './usage-policy.mjs';

const counters = ['input_tokens', 'prompt_tokens', 'output_tokens', 'completion_tokens', 'total_tokens',
  'cache_read_input_tokens', 'cache_creation_input_tokens', 'input_tokens_details.cached_tokens',
  'prompt_tokens_details.cached_tokens', 'output_tokens_details.reasoning_tokens', 'completion_tokens_details.reasoning_tokens'];
const google = ['promptTokenCount', 'prompt_token_count', 'candidatesTokenCount', 'candidates_token_count',
  'cachedContentTokenCount', 'cached_content_token_count', 'thoughtsTokenCount', 'thoughts_token_count', 'totalTokenCount', 'total_token_count'];
const leaves = new Set(['type', 'status', 'response.status', 'object', 'id', 'response.id', 'message.id',
  'model', 'response.model', 'message.model', 'modelVersion', 'model_version', 'responseId', 'response_id',
  'error.code', 'error.type', 'response.error.code', 'response.error.type',
  ...['', 'usage.', 'response.usage.', 'message.usage.'].flatMap(p => counters.map(k => p + k)),
  ...['usageMetadata.', 'usage_metadata.'].flatMap(p => google.map(k => p + k))]);
const prefixes = new Set(['']);
for (const path of leaves) { const parts = path.split('.'); while (parts.length) { prefixes.add(parts.join('.')); parts.pop(); } }

// Validate the whole JSON document while retaining only a fixed set of scalar
// usage paths. Text, tool arguments, images and arrays never enter an accumulator.
// Memory is bounded by 256 stack frames, a 512-character lexeme and the schema.
function projection() {
  const stack = [], values = new Map();
  let started = false, complete = false, bad = false, lex = '', raw = '', large = false, numberState = '';
  let escape = false, hex = 0, key = false, path = null, literal = '', literalValue;
  const space = c => c === ' ' || c === '\t' || c === '\r' || c === '\n';
  function save(value) { if (path && prefixes.has(path)) values.set(path, value); }
  function scalarEnd() { if (!stack.length) complete = true; }
  function numberEnd() {
    if (!['zero', 'integer', 'fraction', 'exponent'].includes(numberState)) bad = true;
    else save(large ? Infinity : Number(raw));
    lex = ''; scalarEnd();
  }
  function numberCharacter(c) {
    const digit = c >= '0' && c <= '9';
    if (numberState === 'sign' && digit) numberState = c === '0' ? 'zero' : 'integer';
    else if (numberState === 'integer' && digit) {}
    else if (['zero', 'integer'].includes(numberState) && c === '.') numberState = 'dot';
    else if (['dot', 'fraction'].includes(numberState) && digit) numberState = 'fraction';
    else if (['zero', 'integer', 'fraction'].includes(numberState) && /[Ee]/.test(c)) numberState = 'e';
    else if (numberState === 'e' && /[+-]/.test(c)) numberState = 'exponentSign';
    else if (['e', 'exponentSign', 'exponent'].includes(numberState) && digit) numberState = 'exponent';
    else bad = true;
    if (!large) { if (raw.length >= 512) { large = true; raw = ''; } else raw += c; }
  }
  function begin(frame) {
    if (!frame) { started = true; return ''; }
    frame.mode = 'end';
    const candidate = !frame.array && frame.path !== null && frame.key !== null
      ? (frame.path ? frame.path + '.' : '') + frame.key : null;
    const next = prefixes.has(candidate) ? candidate : null;
    // Last duplicate member wins, including replacement of an entire subtree.
    if (next !== null) for (const old of values.keys()) if (old === next || old.startsWith(next + '.')) values.delete(old);
    return next;
  }
  function feed(text) { for (let i = 0; !bad && i < text.length; i++) {
    const c = text[i], frame = stack.at(-1);
    if (lex === 'string') {
      if (hex) { if (!/[a-fA-F0-9]/.test(c)) { bad = true; break; } hex--; }
      else if (escape) { escape = false; if (c === 'u') hex = 4; else if (!'"\\/bfnrt'.includes(c)) { bad = true; break; } }
      else if (c === '"') {
        let value = null;
        if (!large && (key || prefixes.has(path))) value = JSON.parse('"' + raw + '"');
        else if (large && !key) value = '';
        if (key) { frame.key = typeof value === 'string' && !value.includes('.') ? value : null; frame.mode = 'colon'; }
        else { save(value); scalarEnd(); }
        lex = ''; continue;
      } else if (c === '\\') escape = true; else if (c.charCodeAt(0) < 32) { bad = true; break; }
      if (!large && (key || prefixes.has(path))) { if (raw.length >= 512) { large = true; raw = ''; } else raw += c; }
      continue;
    }
    if (lex === 'literal') {
      if (c !== literal[0]) { bad = true; break; } literal = literal.slice(1);
      if (!literal) { save(literalValue); lex = ''; scalarEnd(); } continue;
    }
    if (lex === 'number') {
      if (/[0-9Ee+.-]/.test(c)) { numberCharacter(c); continue; }
      numberEnd(); i--; continue;
    }
    if (space(c)) continue;
    if (complete) { bad = true; break; }
    if (frame && ((c === '}' && !frame.array) || (c === ']' && frame.array)) && ['first', 'end'].includes(frame.mode)) {
      stack.pop(); if (!stack.length) complete = true; continue;
    }
    if (frame?.mode === 'end') { if (c !== ',') { bad = true; break; } frame.mode = frame.array ? 'value' : 'key'; continue; }
    if (frame?.mode === 'colon') { if (c !== ':') { bad = true; break; } frame.mode = 'value'; continue; }
    key = !!frame && !frame.array && ['first', 'key'].includes(frame.mode);
    if (key && c !== '"') { bad = true; break; }
    path = key ? null : begin(frame);
    if (c === '"') { lex = 'string'; raw = ''; large = false; continue; }
    if (c === '{' || c === '[') {
      if (stack.length >= 256) throw new Error('Upstream usage inspection nesting limit');
      save(c === '[' ? [] : {});
      stack.push({ array: c === '[', path: c === '[' ? null : path, mode: 'first', key: null }); continue;
    }
    if (c === 't' || c === 'f' || c === 'n') { lex = 'literal'; literal = ({ t: 'rue', f: 'alse', n: 'ull' })[c]; literalValue = ({ t: true, f: false, n: null })[c]; continue; }
    if (c === '-' || /[0-9]/.test(c)) { lex = 'number'; raw = c; large = false; numberState = c === '-' ? 'sign' : c === '0' ? 'zero' : 'integer'; continue; }
    bad = true;
  } }
  return { feed, finish() {
    if (lex === 'number') numberEnd();
    if (bad || !started || !complete || lex || stack.length) return null;
    const result = {};
    for (const [name, value] of values) {
      const parts = name.split('.'); let node = result;
      for (const part of parts.slice(0, -1)) node = node[part] ??= {};
      node[parts.at(-1)] = value;
    }
    return result;
  } };
}

export function createUsageProjection(contentType, onDocument, onTerminalChatUsage) {
  const type = String(contentType ?? '').split(';')[0].trim().toLowerCase();
  const sse = type === 'text/event-stream', json = /^application\/(?:[a-z0-9.+-]+\+)?json$/.test(type);
  const decoder = new StringDecoder('utf8');
  let doc = projection(), prefix = '', mode = 'prefix', afterCR = false, initial = true;
  let hasData = false, sentinel = '', finalUsage, sawDone = false, dataAfterDone = false;
  function settle() {
    const value = doc.finish();
    if (value) onDocument(value);
    if (onTerminalChatUsage && (hasData || json)) {
      if (sawDone) dataAfterDone = true;
      if (sse && sentinel?.trim() === '[DONE]') sawDone = true;
      else finalUsage = terminalChatUsage(value);
    }
    doc = projection(); hasData = false; sentinel = '';
  }
  function data(text) {
    doc.feed(text); hasData = true;
    // Keep only enough text to identify the SSE completion marker.
    if (onTerminalChatUsage && sentinel !== null) sentinel = sentinel.length + text.length <= 64 ? sentinel + text : null;
  }
  function fragment(part) {
    let i = 0;
    while (i < part.length && mode === 'prefix') { prefix += part[i++]; if (prefix === 'data:') mode = 'data'; else if (!'data:'.startsWith(prefix)) mode = 'skip'; }
    if (mode === 'data') data(part.slice(i));
  }
  function line() {
    if (mode === 'prefix' && !prefix) settle();
    else if (mode === 'data' || prefix === 'data') data('\n');
    mode = 'prefix'; prefix = '';
  }
  function observe(text) {
    if (!sse) { if (json) doc.feed(text); return; }
    if (initial && text) { initial = false; if (text[0] === '\uFEFF') text = text.slice(1); }
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (afterCR) { afterCR = false; if (c === '\n') { start = i + 1; continue; } }
      if (c === '\r' || c === '\n') { fragment(text.slice(start, i)); line(); afterCR = c === '\r'; start = i + 1; }
    }
    fragment(text.slice(start));
  }
  return new Transform({
    transform(chunk, _, callback) { try { observe(decoder.write(chunk)); callback(null, chunk); } catch (error) { callback(error); } },
    flush(callback) {
      try {
        observe(decoder.end());
        if (sse) line();
        settle();
        if (finalUsage && (json || (sawDone && !dataAfterDone))) onTerminalChatUsage(finalUsage);
        callback();
      } catch (error) { callback(error); }
    },
  });
}
