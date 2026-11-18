import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { textReplacement } from './secrets.mjs';

// Successful responses never enter this transform. Buffer at most one bounded
// error document / SSE event. Oversized or malformed JSON fails closed without
// echoing upstream internals or accidentally changing the type of a JSON token.
const limit = 1024 * 1024;
export function structuredErrorAlias({ model, protocol, redact, sse, status }) {
  const name = protocol === 'google' ? model.upstreamModel.replace(/^models\//, '') : model.upstreamModel;
  const replace = textReplacement(name, model.id);
  const qualified = protocol === 'google' ? textReplacement('models/' + name, 'models/' + model.id) : null;
  const fallback = JSON.stringify({error:{code:status,message:'Upstream error details unavailable'}});
  const clean = value => redact.text(value);
  const substitute = value => clean(qualified ? replace(qualified(clean(value))) : replace(clean(value)));
  function document(source) {
    try {
      JSON.parse(source); // Validate grammar, but do not round-trip large numeric IDs.
      return source.replace(/"(?:[^"\\]|\\[\s\S])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?|true|false|null/g, (token, offset) => {
        if (token[0] !== '"') {
          const masked = clean(token);
          return masked === token ? token : JSON.stringify(masked);
        }
        let next = offset + token.length;
        while (' \t\r\n'.includes(source[next]) && next < source.length) next++;
        const value = JSON.parse(token);
        const result = source[next] === ':' ? clean(value) : substitute(value);
        return result === value ? token : JSON.stringify(result);
      });
    } catch { return fallback; }
  }
  const decoder = new StringDecoder('utf8');
  let pieces = [], bytes = 0, oversized = false, afterCR = false, lineStart = true;
  function append(s) {
    if (!s || oversized) return;
    bytes += Buffer.byteLength(s);
    if (bytes > limit) { oversized = true; pieces = []; }
    else pieces.push(s);
  }
  function emit(self) {
    if (!bytes && !oversized) return;
    const raw = pieces.join('');
    if (!sse) self.push(oversized ? fallback : document(raw));
    else if (oversized) self.push('data: ' + fallback + '\n\n');
    else {
      const fields = [], data = [];
      for (const line of raw.split('\n')) {
        if (line === 'data' || line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5));
        else if (line) fields.push(clean(line));
      }
      if (data.length) {
        const payload = data.join('\n');
        const result = payload === '[DONE]' ? payload : document(payload);
        for (const line of result.split('\n')) fields.push('data: ' + line);
      }
      self.push(fields.join('\n') + '\n\n');
    }
    pieces = []; bytes = 0; oversized = false;
  }
  function accept(self, text) {
    if (!sse) { append(text); return; }
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (afterCR) { afterCR = false; if (ch === '\n') { start = i + 1; continue; } }
      if (ch !== '\r' && ch !== '\n') { lineStart = false; continue; }
      append(text.slice(start,i));
      if (lineStart) emit(self); else append('\n');
      afterCR = ch === '\r'; lineStart = true; start = i + 1;
    }
    append(text.slice(start));
  }
  return new Transform({transform(chunk, _, cb) { accept(this, decoder.write(chunk)); cb(); },
    flush(cb) { accept(this, decoder.end()); emit(this); cb(); }});
}
