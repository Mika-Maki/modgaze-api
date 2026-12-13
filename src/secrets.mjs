import { Transform } from 'node:stream';

const MASK = '[REDACTED]';

// A finite, acyclic NFA avoids enumerating exponentially many mixed raw/JSON
// spellings. Only JSON escapes and encodeURIComponent spellings are recognized;
// this is not a guarantee against arbitrary upstream encodings or encryption.
function compile(values, bytes) {
  const nodes = [{ edges: new Map(), terminal: false }];
  // Share logical credential prefixes, while keeping raw/JSON spellings and
  // whole-key URI spellings in separate tries. Joining those two languages
  // would incorrectly accept a mixture of partial URI and JSON encodings.
  const rawChildren = new Map(), uriChildren = new Map();
  function children(index, from) {
    let result = index.get(from);
    if (!result) index.set(from, result = new Map());
    return result;
  }
  const node = () => { nodes.push({ edges: new Map(), terminal: false }); return nodes.length - 1; };
  const units = value => bytes ? [...Buffer.from(value)] : value.split('').map(c => c.charCodeAt(0));
  function edge(from, unit, to) {
    let targets = nodes[from].edges.get(unit);
    if (!targets) nodes[from].edges.set(unit, targets = new Set());
    targets.add(to);
  }
  function path(from, to, spelling, foldedHex = false) {
    const input = units(spelling);
    for (let i = 0; i < input.length; i++) {
      const next = i === input.length - 1 ? to : node();
      edge(from, input[i], next);
      // Only generated escape spellings reach this branch: raw key bytes
      // remain case-sensitive, including letters following literal backslashes.
      if (foldedHex && input[i] >= 97 && input[i] <= 102) edge(from, input[i] - 32, next);
      from = next;
    }
  }
  for (const value of values) {
    let from = 0;
    for (const char of value) {
      const shared = children(rawChildren, from);
      if (shared.has(char)) { from = shared.get(char); continue; }
      const to = node();
      shared.set(char, to);
      const loneSurrogate = char.length === 1 && char.charCodeAt(0) >= 0xd800 && char.charCodeAt(0) <= 0xdfff;
      const spellings = new Set([JSON.stringify(char).slice(1, -1)]);
      if (!bytes || !loneSurrogate) spellings.add(char);
      if (char === '/') spellings.add(String.fromCharCode(92) + '/');
      for (const spelling of spellings) path(from, to, spelling);
      const escaped = char.split('').map(c => String.fromCharCode(92) + 'u' + c.charCodeAt(0).toString(16).padStart(4, '0')).join('');
      path(from, to, escaped, true);
      from = to;
    }
    nodes[from].terminal = true;
    // URI encoding is an additional whole-key spelling, not recursive decoding.
    // Lone surrogates have no encodeURIComponent representation.
    try {
      const encoded = encodeURIComponent(value);
      if (encoded === value) continue; // Already covered by the raw spelling.
      let at = 0, state = 0;
      while (at < encoded.length) {
        const percent = encoded[at] === '%';
        const spelling = encoded.slice(at, at + (percent ? 3 : 1));
        const token = percent ? spelling.toLowerCase() : spelling;
        const shared = children(uriChildren, state);
        let next = shared.get(token);
        // encodeURIComponent produces uppercase hex; normalize just percent bytes.
        if (next === undefined) {
          next = node(); shared.set(token, next);
          path(state, next, token, percent);
        }
        state = next;
        at += spelling.length;
      }
      nodes[state].terminal = true;
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
    }
  }
  return nodes;
}

function scanner(nodes, bytes, replace = MASK, wholeToken = false) {
  const empty = bytes ? Buffer.alloc(0) : '';
  const replacement = bytes ? Buffer.from(replace) : replace;
  let pending = empty;
  let previous = '';
  let savedStates = null, savedOffset = 0, savedMatch = -1;
  const slice = (value, start, end) => bytes ? value.subarray(start, end) : value.slice(start, end);
  const join = parts => bytes ? Buffer.concat(parts) : parts.join('');
  const ascii = value => bytes ? value.toString('latin1') : value;
  const token = value => /[A-Za-z0-9_./-]/.test(value);
  // Model names must not match a prefix/suffix of a different model. Decode
  // just adjacent characters; punctuation lookahead needs at most twelve bytes.
  function before(input, cursor) {
    const prefix = previous + ascii(slice(input, Math.max(0, cursor - 6), cursor));
    const escaped = /(?:\\u([a-f0-9]{4})|%([a-f0-9]{2})|\\(\/))$/i.exec(prefix);
    return token(escaped ? escaped[3] ?? String.fromCharCode(parseInt(escaped[1] ?? escaped[2], 16)) : prefix.slice(-1));
  }
  function next(input, cursor, final) {
    const suffix = ascii(slice(input, cursor, cursor + 6));
    if (!suffix) return final ? { char: '', size: 0 } : null;
    if (suffix[0] === '\\') {
      if (!final && (suffix.length === 1 || (suffix[1] === 'u' && suffix.length < 6))) return null;
      if (/^\\u[a-f0-9]{4}$/i.test(suffix)) return { char: String.fromCharCode(parseInt(suffix.slice(2), 16)), size: 6 };
      if (suffix[1] === '/') return { char: '/', size: 2 };
    }
    if (suffix[0] === '%') {
      if (!final && suffix.length < 3) return null;
      if (/^%[a-f0-9]{2}/i.test(suffix)) return { char: String.fromCharCode(parseInt(suffix.slice(1, 3), 16)), size: 3 };
    }
    return { char: suffix[0], size: 1 };
  }
  function after(input, cursor, final) {
    const first = next(input, cursor, final);
    if (!first) return null;
    // Sentence punctuation differs from .version / :variant model suffixes.
    if (first.char === '.' || first.char === ':') {
      const second = next(input, cursor + first.size, final);
      if (!second) return null;
      return second.char !== '.' && token(second.char);
    }
    return token(first.char);
  }
  function remember(input, end) {
    if (wholeToken) previous = (previous + ascii(slice(input, Math.max(0, end - 6), end))).slice(-6);
  }
  return (chunk, final = false) => {
    const input = pending.length ? (bytes ? Buffer.concat([pending, chunk]) : pending + chunk) : chunk;
    const parts = [];
    let cursor = 0, unchanged = 0;
    while (cursor < input.length) {
      let states = savedStates;
      let at = states ? savedOffset : cursor;
      let match = states ? savedMatch : -1;
      savedStates = null;
      if (!states) {
        const first = bytes ? input[cursor] : input.charCodeAt(cursor);
        if (!nodes[0].edges.has(first)) { cursor++; continue; }
        if (wholeToken && before(input, cursor)) { cursor++; continue; }
        states = [0];
      }
      while (at < input.length && states.length) {
        const unit = bytes ? input[at] : input.charCodeAt(at);
        const next = new Set();
        for (const state of states) {
          for (const target of nodes[state].edges.get(unit) ?? []) next.add(target);
        }
        at++;
        states = [];
        for (const target of next) {
          if (nodes[target].terminal) match = at;
          if (nodes[target].edges.size) states.push(target);
        }
      }
      const suffixIsToken = wholeToken && match >= 0 ? after(input, match, final) : false;
      if ((states.length || suffixIsToken === null) && !final) {
        // Delay only an actual candidate prefix. In particular, a complete
        // short key must wait while a longer key at this same start can match.
        if (cursor > unchanged) parts.push(slice(input, unchanged, cursor));
        const tail = slice(input, cursor);
        pending = bytes ? Buffer.from(tail) : tail;
        remember(input, cursor);
        savedStates = states;
        savedOffset = at - cursor;
        savedMatch = match < 0 ? -1 : match - cursor;
        return join(parts);
      }
      if (match >= 0 && !suffixIsToken) {
        if (cursor > unchanged) parts.push(slice(input, unchanged, cursor));
        parts.push(replacement);
        cursor = match;
        unchanged = cursor;
      } else {
        cursor++;
      }
    }
    if (cursor > unchanged) parts.push(slice(input, unchanged, cursor));
    remember(input, input.length);
    pending = empty;
    savedStates = null;
    return join(parts);
  };
}

function scannerStream(nodes, replacement = MASK, wholeToken = false) {
  const replace = scanner(nodes, true, replacement, wholeToken);
  return new Transform({
    transform(chunk, encoding, callback) {
      // One push per input chunk preserves native Transform backpressure.
      // Only a candidate match and its optional boundary remain buffered.
      const output = replace(chunk);
      if (output.length) this.push(output);
      callback();
    },
    flush(callback) {
      const output = replace(Buffer.alloc(0), true);
      if (output.length) this.push(output);
      callback();
    },
  });
}

// Reuse the credential scanner's raw, JSON-escaped and URI spellings for
// request-local substitutions without changing credential masking defaults.
export function createReplacementStream(value, replacement, { wholeToken = false } = {}) {
  return scannerStream(compile([value], true), replacement, wholeToken);
}

export function textReplacement(value, replacement) {
  const nodes = compile([value], false);
  return input => scanner(nodes, false, replacement, true)(input, true);
}

export function resolvedCredentials(resolved) {
  return resolved.groups.flatMap(group => [
    group.upstreamApiKey, ...(group.apiKeys ?? []), ...(group.virtualApiKeys ?? []),
    ...(group.upstreams ?? []).flatMap(upstream => upstream.apiKeys ?? []),
    ...Object.values(group.routes ?? {}).map(item => item?.upstreamApiKey),
    ...(group.models ?? []).flatMap(item => Object.values(item.routes ?? {}).map(route => route?.upstreamApiKey)),
  ]).filter(value => typeof value === 'string');
}

export function secretRedactor(secrets) {
  const values = [...new Set(secrets)].filter(value => value.length);
  const textNodes = compile(values, false);
  const byteNodes = compile(values, true);
  return {
    text(value) { return scanner(textNodes, false)(String(value), true); },
    stream() {
      return scannerStream(byteNodes);
    },
  };
}
