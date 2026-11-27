import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(id);
const unavailable = () => Object.assign(new Error('Response not available for this API key and route'), { status: 404, type: 'not_found_error' });

// Intentionally process-local: after restart, expiry or eviction, old objects are denied.
// Only hashes and public model IDs are stored, never upstream credentials or response bodies.
export function createResponseScope({ maxEntries = 10000, ttlMs = 3600000, now = Date.now } = {}) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0 || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error('Invalid response scope bounds');
  const entries = new Map();
  const index = (owner, id) => JSON.stringify([owner, id]);
  const prune = () => {
    const time = now();
    for (const [key, record] of entries) {
      if (record.expires > time) break;
      entries.delete(key);
    }
  };
  return {
    remember(owner, id, binding) {
      if (!validId(id)) return;
      prune();
      const key = index(owner, id);
      // An ID cannot silently migrate between models/routes, even on a collision.
      const previous = entries.get(key);
      if (previous && (previous.fingerprint !== binding.fingerprint || previous.modelId !== binding.modelId)) return;
      entries.delete(key);
      entries.set(key, { ...binding, expires: now() + ttlMs });
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    },
    require(owner, id) {
      prune();
      const record = validId(id) && entries.get(index(owner, id));
      if (!record || record.expires <= now()) throw unavailable();
      return record;
    },
    forget(owner, id) { entries.delete(index(owner, id)); },
    get size() { prune(); return entries.size; },
  };
}

// Validate JSON incrementally. Keep only object keys, scalar discriminators and
// ID candidates; generated downstream frames never pass through this scanner.
function document() {
  let bad=false, finished=false, started=false, lex='', raw='', big=false, escape=false, hex=0;
  let isKey=false, capture='', literal=''; const stack=[], values=new Map();
  const ws = c => c===' ' || c==='\t' || c==='\r' || c==='\n';
  const paths=new Set(['id','object','role','type','response_id','response.id','response.object','response.type','reply','encrypted_reply']);
  function field(frame) {
    if(frame.array || frame.path===null)return null;
    const p=frame.path ? frame.path+'.'+frame.key : frame.key;
    // A dotted top-level key must never impersonate a nested response.id.
    return frame.key?.includes('.') ? null : p;
  }
  function value(frame) {
    const path=frame && field(frame);
    if(frame)frame.mode='end';
    if(paths.has(path)) { if(values.has(path))bad=true;values.set(path,null); }
    return path;
  }
  function feed(input) {for(let i=0;!bad && i<input.length;i++) {
    const c=input[i],f=stack.at(-1);
    if(lex==='string') {
      if(hex) {if(!/[a-fA-F0-9]/.test(c)){bad=true;break;}hex--;}
      else if(escape) {escape=false;if(c==='u')hex=4;else if(!'"\\/bfnrt'.includes(c)){bad=true;break;}}
      else if(c==='"') {let result=null;if(!big && (isKey || paths.has(capture))) result=JSON.parse('"'+raw+'"');
        if(isKey){f.key=result;f.mode='colon';}else if(paths.has(capture))values.set(capture,capture==='reply'||capture==='encrypted_reply'?true:result);
        lex='';continue;
      } else if(c==='\\')escape=true;else if(c.charCodeAt(0)<32){bad=true;break;}
      if(!big && (isKey || paths.has(capture))) {if(raw.length>=2048)big=true;else raw+=c;}continue;
    }
    if(lex==='literal'){if(c!==literal[0]){bad=true;break;}literal=literal.slice(1);if(!literal)lex='';continue;}
    if(lex==='number'){if(/[0-9Ee+.-]/.test(c)){if(raw.length>=256){bad=true;break;}raw+=c;continue;}
      if(!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?$/.test(raw)){bad=true;break;}lex='';i--;continue;}
    if(ws(c))continue;
    if(finished){bad=true;break;}
    if(!started){if(c!=='{'){bad=true;break;}started=true;stack.push({array:false,path:'',mode:'first'});continue;}
    if((c==='}'&&!f.array || c===']'&&f.array) && (f.mode==='first'||f.mode==='end')) {stack.pop();if(!stack.length)finished=true;continue;}
    if(f.mode==='end'){if(c!==','){bad=true;break;}f.mode=f.array?'value':'key';continue;}
    if(f.mode==='colon'){if(c!==':'){bad=true;break;}f.mode='value';continue;}
    isKey=!f.array&&(f.mode==='first'||f.mode==='key');
    if(isKey && c!=='"'){bad=true;break;}
    capture=isKey?null:value(f);
    if(c==='"'){lex='string';raw='';big=false;continue;}
    if(c==='{'||c==='['){if(stack.length>=64){bad=true;break;}stack.push({array:c==='[',path:capture==='response'?'response':null,mode:'first'});continue;}
    if(c==='t'||c==='f'||c==='n'){lex='literal';literal=({t:'rue',f:'alse',n:'ull'})[c];continue;}
    if(c==='-'||/[0-9]/.test(c)){lex='number';raw=c;continue;}bad=true;
  }}
  const lifecycle = new Set(['response.created','response.queued','response.in_progress','response.completed','response.incomplete','response.failed','response.cancelled']);
  return {feed, id(sse,event) {
    if(bad || !finished || lex)return null;
    const id=values.get('id'),type=values.get('type');
    const matches=(k,v)=>!values.has(k)||values.get(k)===v;
    if(!matches('response.object','response') || !matches('response.type','response'))return null;
    // These objects identify output items, not Responses API resources.
    if (values.has('role'))return null;
    if(!sse) {
      if(!matches('object','response') || !matches('type','response') || values.has('reply') || values.has('encrypted_reply'))return null;
      return validId(id)?id:null;
    }
    if(event && !lifecycle.has(event) || values.has('type') && !lifecycle.has(type) || event && type && event!==type)return null;
    if(values.has('response.id') && values.has('response_id') && values.get('response.id')!==values.get('response_id'))return null;
    const candidate=values.get('response.id') ?? values.get('response_id');
    return validId(candidate)?candidate:null;
  }};
}

export function createResponseObserver(contentType,onId) {
  const type=String(contentType??'').split(';')[0].trim().toLowerCase(),sse=type==='text/event-stream';
  const json=/^application\/(?:[a-z0-9.+-]+\+)?json$/.test(type);
  const decoder=new StringDecoder('utf8');let doc=document(),prefix='',mode='prefix',afterCR=false,event='',name='',sawEvent=false;
  function fragment(part){let i=0;while(i<part.length && mode==='prefix'){
    prefix+=part[i++];if(prefix==='data:')mode='data';else if(prefix==='event:')mode='event';else if(!'data:'.startsWith(prefix)&&!'event:'.startsWith(prefix))mode='skip';
  } if(mode==='data')doc.feed(part.slice(i));else if(mode==='event')name=(name+part.slice(i,i+128)).slice(0,128);}
  function settle(){const id=doc.id(sse,event);if(id)onId(id);doc=document();event='';sawEvent=false;}
  function line(){if(mode==='prefix'&&!prefix)settle();else if(mode==='data'||prefix==='data')doc.feed('\n');else if(mode==='event'||prefix==='event'){event=sawEvent?'invalid':name.replace(/^ /,'');sawEvent=true;} mode='prefix';prefix='';name='';}
  function observe(text){if(!sse){if(json)doc.feed(text);return;} let start=0;
    for(let i=0;i<text.length;i++){const c=text[i];if(afterCR){afterCR=false;if(c==='\n'){start=i+1;continue;}}
      if(c==='\n'||c==='\r'){fragment(text.slice(start,i));line();afterCR=c==='\r';start=i+1;}}
    fragment(text.slice(start));}
  return new Transform({ transform(chunk,_,cb){try{observe(decoder.write(chunk));cb(null,chunk);}catch(e){cb(e);}},
    flush(cb){try{observe(decoder.end());if(sse)line();settle();cb();}catch(e){cb(e);}} });
}
