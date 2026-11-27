import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { randomUUID } from 'node:crypto';
import { decryptFernetReply } from './fernet-reply.mjs';

const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const token = x => typeof x === 'string' && /^gAAAAA[A-Za-z0-9_-]{92,}={0,2}$/.test(x);
const invalid = () => new Error('Unable to read upstream assistant reply');
const outputText = text => ({type:'output_text',text,annotations:[]});
const message = text => ({id:'msg_'+randomUUID(),type:'message',role:'assistant',status:'completed',content:[outputText(text)]});
const replyTypes = new Set(['reply','assistant.reply','reply.done','message']);
function eligible(o) { return object(o) && (!o.role || o.role==='assistant') && (!o.type || replyTypes.has(o.type)); }
function supplied(o) { return object(o) && (Object.hasOwn(o,'reply') || Object.hasOwn(o,'encrypted_reply')); }
function conversions(model) {
  const decrypt = value => { try { return decryptFernetReply(value,model.fernetKeyEnv ? process.env[model.fernetKeyEnv] : undefined); } catch { throw invalid(); } };
  function publicString(value) { if(typeof value!=='string')throw invalid();return token(value)?decrypt(value):value; }
  function read(o) {
    if(typeof o.reply==='string' && o.reply.length) return publicString(o.reply);
    if(object(o.reply) && o.reply.role==='assistant' && typeof o.reply.content==='string') return publicString(o.reply.content);
    if(Object.hasOwn(o,'encrypted_reply'))return decrypt(o.encrypted_reply);
    if(o.reply==='')return ''; throw invalid();
  }
  function assistant(o, responses=false) {
    if(!object(o) || (o.role && o.role!=='assistant'))return false;
    let changed=false;
    if(token(o.content)) {o.content=decrypt(o.content);changed=true;}
    if(Array.isArray(o.content))for(const part of o.content)if(part?.type==='output_text' && token(part.text)) {part.text=decrypt(part.text);changed=true;}
    const visible = (typeof o.content==='string' && o.content.length>0) || (Array.isArray(o.content) && o.content.some(p=>p?.text || p?.type==='refusal')) || o.tool_calls?.length || o.function_call || o.refusal;
    // Native Responses encrypted_content is resumable protocol state, not an
    // invitation to decrypt it. Recover legacy assistant replies only with an
    // explicitly configured key; leave unused protocol state on the wire.
    let recoveredContent = false;
    if(!visible && (supplied(o) || (Object.hasOwn(o,'encrypted_content') && (!responses || model.fernetKeyEnv)))) {
      const text = supplied(o) ? read(o) : decrypt(o.encrypted_content);
      recoveredContent = !supplied(o);
      o.content=responses ? [outputText(text)] : text;changed=true;
    }
    for (const k of ['reply','encrypted_reply', ...(!responses || recoveredContent ? ['encrypted_content'] : [])]) if(Object.hasOwn(o,k)) {delete o[k];changed=true;}
    return changed;
  }
  function standard(o) {
    let changed=false;
    if(Array.isArray(o.choices))for(const c of o.choices) if(object(c))changed=assistant(c.message ?? c.delta) || changed;
    if(Array.isArray(o.output)) {
      for(const item of o.output)if(item?.type==='message' && item.role==='assistant')changed=assistant(item,true) || changed;
      if(token(o.output_text)) {o.output_text=decrypt(o.output_text);changed=true;}
      const text=o.output.filter(i=>i?.type==='message' && i.role==='assistant').flatMap(i=>Array.isArray(i.content)?i.content:[]).filter(p=>p?.type==='output_text').map(p=>p.text).join('');
      const visible=text || o.output_text || o.output.some(i=>i?.type!=='reasoning' && i?.type!=='message' || i?.content?.some?.(p=>p?.type==='refusal'));
      if(!visible && !supplied(o) && model.fernetKeyEnv) for(const item of o.output){
        if(item?.type!=='reasoning' || !token(item.encrypted_content))continue;
        // An opaque reasoning blob is not assistant text. Only an authenticated,
        // explicitly marked public reply inside it may be recovered.
        let inner;try {inner=JSON.parse(decrypt(item.encrypted_content));}catch {continue;}
        let text;
        if(eligible(inner) && typeof inner.reply==='string')text=inner.reply;
        else if(inner?.role==='assistant' && inner.phase==='final_answer' && typeof inner.content==='string')text=inner.content;
        if(typeof text==='string') {o.output.push(message(text));o.output_text=text;changed=true;break;}
      }
      if(changed && text && !o.output_text)o.output_text=text;
      if(!visible && supplied(o)) {const answer=read(o);o.output.push(message(answer));o.output_text=answer;changed=true;}
    }
    if(Array.isArray(o.choices) && o.choices.length && supplied(o)) {
      const c=o.choices[0].message ?? o.choices[0].delta;
      if(c && !c.content && !c.tool_calls?.length && !c.refusal){c.content=read(o);changed=true;}
    }
    for (const k of ['reply','encrypted_reply']) if(Object.hasOwn(o,k)){delete o[k];changed=true;}
    return changed;
  }
  return {read,standard,assistant,publicString};
}
function makeDoc(protocol,model,o,text) {
  const chat=protocol==='chat', id=typeof o.id==='string'?o.id:(chat?'chatcmpl-':'resp_')+randomUUID();
  const base={id,model:model.id,...(object(o.usage)?{usage:o.usage}:{})}, now=Math.floor(Date.now()/1000);
  if(chat)return {...base,object:'chat.completion',created:now,choices:[{index:0,message:{role:'assistant',content:text,...(Array.isArray(o.tool_calls)?{tool_calls:o.tool_calls}:{})},finish_reason:o.finish_reason ?? (o.tool_calls?.length?'tool_calls':'stop')}]};
  const tools=(Array.isArray(o.tool_calls)?o.tool_calls:[]).map(call=>({type:'function_call',id:'fc_'+randomUUID(),call_id:call.id,name:call.function?.name,arguments:call.function?.arguments,status:'completed'}));
  return {...base,object:'response',status:'completed',created_at:now,output_text:text,output:[message(text),...tools]};
}
const data = x => 'data: '+JSON.stringify(x)+'\n\n';
function events(doc,protocol) {
  if(protocol==='chat') {
    const {id,created,model,choices,usage}=doc,base={id,object:'chat.completion.chunk',created,model};
    return data({...base,choices:choices.map(c=>({index:c.index,delta:{...c.message,...(Array.isArray(c.message?.tool_calls)?{tool_calls:c.message.tool_calls.map((tool,index)=>({...tool,index}))}:{})},finish_reason:null}))})+data({...base,choices:choices.map(c=>({index:c.index,delta:{},finish_reason:c.finish_reason})),...(usage?{usage}:{})})+'data: [DONE]\n\n';
  }
  let seq=0;const emit=(type,body)=>'event: '+type+'\n'+data({type,sequence_number:seq++,...body});
  let out=emit('response.created',{response:{...doc,status:'in_progress',output:[],output_text:'',usage:null}});
  for(const [output_index,item] of doc.output.entries()){
    out+=emit('response.output_item.added',{output_index,item:{...item,status:'in_progress',...(Array.isArray(item.content)?{content:[]}:{})}});
    for(const [content_index,part] of (Array.isArray(item.content)?item.content:[]).entries()){
      if(!['output_text','reasoning_text'].includes(part?.type))continue;
      const at={output_index,item_id:item.id,content_index}, event='response.'+part.type;
      out+=emit('response.content_part.added',{...at,part:{...part,text:''}})+emit(event+'.delta',{...at,delta:part.text})+emit(event+'.done',{...at,text:part.text})+emit('response.content_part.done',{...at,part});
    }
    out+=emit('response.output_item.done',{output_index,item});
  }
  // Legacy snapshots without a status are treated as completed. Never turn
  // an explicit nonterminal or unrecognized status into a successful finish.
  const status=doc.status ?? 'completed';
  if(!['completed','failed','incomplete','cancelled','queued','in_progress'].includes(status))return out;
  return out+emit('response.'+status,{response:doc});
}
export function replyCompatibility({protocol,model,contentType,streamRequested,onWrappedId}) {
  const media=contentType.split(';')[0].trim().toLowerCase(),sse=media==='text/event-stream',plain=media==='text/plain';
  if(!sse && !plain && !/^application\/(?:[a-z0-9.+-]+\+)?json$/.test(media))return null;
  const stream=sse || streamRequested, convert=conversions(model), decoder=new StringDecoder('utf8');
  let pieces=[], current=false, afterCR=false, initial=true, pending=null, native=false, ended=false;
  function wrapped(o,text) {
    const doc=makeDoc(protocol,model,o,text);
    if(protocol==='responses' && object(o) && !Object.hasOwn(o,'role') && (!Object.hasOwn(o,'object') || o.object==='response') && (!Object.hasOwn(o,'type') || ['reply','assistant.reply','reply.done'].includes(o.type)) && /^[a-zA-Z0-9_-]{1,256}$/.test(typeof o.id==='string'?o.id:'')) onWrappedId?.(o.id);
    return doc;
  }
  function document(source){
    const o=plain ? source : JSON.parse(source);
    if(object(o) && (Array.isArray(o.choices)||Array.isArray(o.output))) {const changed=convert.standard(o);return stream?events(o,protocol):changed?JSON.stringify(o):source;}
    if(typeof o==='string' || (eligible(o) && supplied(o))){const doc=wrapped(o,typeof o==='string'?convert.publicString(o):convert.read(o));return stream?events(doc,protocol):JSON.stringify(doc);}
    return stream?data(o):source;
  }
  function finalize(){if(!pending || native || ended)return '';ended=true;if (wrappedFragments.length && !supplied(pending)) {const value=wrappedFragments.join(''); if (!encryptedFragments && value.startsWith('gAAAAA') && !token(value)) throw invalid(); pending[encryptedFragments?'encrypted_reply':'reply']=value;}const doc=wrapped(pending,convert.read(pending));return events(doc,protocol);}
  // A token prefix can straddle delta events. Hold candidates until the next
  // fragment rules the prefix out or the reply closes; never emit ciphertext.
  const held = new Map();
  let wrappedFragments = [], encryptedFragments = false;
  // Reserve each Chat candidate's place on the wire, including any tool or
  // usage frames between fragments. Only its content may change on release.
  const chatHeld = new Map(), queued = [];
  function releaseChat(key) {
    const state=chatHeld.get(key);
    if(!state)return;
    const value=state.frames.map(f=>f.content).join('');
    if(value.startsWith('gAAAAA') && !token(value))throw invalid();
    const encrypted=token(value), text=encrypted?convert.publicString(value):value;
    for(const [i,f] of state.frames.entries())f.wire=encrypted?f.render(i===0?text:''):f.source;
    chatHeld.delete(key);
  }
  function ordered(wire) {
    if(!queued.length)return wire;
    if(wire)queued.push({wire});
    let count=0, result='';
    while(count<queued.length && queued[count].wire!==null)result+=queued[count++].wire;
    if(count)queued.splice(0,count);
    return result;
  }
  function releaseHeld() {
    for(const key of chatHeld.keys())releaseChat(key);
    let result = '';
    for (const {fragments, emit} of held.values()) {
      const value=fragments.join('');
      if (value.startsWith('gAAAAA') && !token(value)) throw invalid();
      result+=emit(convert.publicString(value));
    }
    held.clear(); return result;
  }
  function holdDelta(key,value,emit) {
    const state=held.get(key);
    if (!state) {
      if (!value || (!'gAAAAA'.startsWith(value) && !value.startsWith('gAAAAA'))) return null;
      held.set(key,{fragments:[value],emit,probe:value.slice(0,6)}); return '';
    }
    state.fragments.push(value);
    if(state.probe.length<6)state.probe=(state.probe+value).slice(0,6);
    if(!'gAAAAA'.startsWith(state.probe)) {held.delete(key);return state.emit(state.fragments.join(''));}
    return '';
  }
  function frame(source){
    const lines=source.split(/\r\n|[\r\n]/),names=lines.filter(l=>l.startsWith('event:')).map(l=>l.slice(6).trim()),raw=lines.filter(l=>l==='data'||l.startsWith('data:')).map(l=>l.slice(5).replace(/^ /,'')).join('\n');
    if(names.some(n=>n.startsWith('codex.')))return source;
    if(raw==='[DONE]')return releaseHeld()+(pending&&!native?finalize():source);
    if(!raw)return source;
    let o;try{o=JSON.parse(raw);}catch{return source;}
    if((o?.type==='reply.delta' || names.includes('reply.delta')) && (!o.role || o.role==='assistant')) {
      const fragment=o.encrypted_reply ?? o.reply ?? o.delta;
      if(typeof fragment!=='string')throw invalid();
      encryptedFragments ||= Object.hasOwn(o,'encrypted_reply');wrappedFragments.push(fragment);pending={};return '';
    }
    const rewrite = v => lines.filter(l=>l && l!=='data' && !l.startsWith('data:')).map(l=>l+'\n').join('')+data(v);
    if (o?.type==='response.output_text.delta' && typeof o.delta==='string') {
      const result=holdDelta('r:'+JSON.stringify([o.item_id,o.output_index,o.content_index]),o.delta,value=>rewrite({...o,delta:value}));
      if(result!==null){native=true;return result;}
    }
    if(Array.isArray(o?.choices) && o.choices.length===1 && typeof o.choices[0]?.delta?.content==='string') {
      const c=o.choices[0], key=c.index??0, content=c.delta.content;
      let state=chatHeld.get(key);
      if(state || (content && ('gAAAAA'.startsWith(content) || content.startsWith('gAAAAA')))) {
        if(!state){state={probe:'',frames:[]};chatHeld.set(key,state);}
        const slot={source,content,wire:null,render:value=>rewrite({...o,choices:[{...c,delta:{...c.delta,content:value}}]})};
        queued.push(slot);state.frames.push(slot);
        if(state.probe.length<6)state.probe=(state.probe+content).slice(0,6);
        if(c.finish_reason || !'gAAAAA'.startsWith(state.probe))releaseChat(key);
        native=true;return '';
      }
    } else if(Array.isArray(o?.choices) && o.choices.some(c=>typeof c?.delta?.content==='string' && (chatHeld.has(c.index??0) || c.delta.content.startsWith('gAAAAA') || (c.delta.content && 'gAAAAA'.startsWith(c.delta.content))))) throw invalid();
    if(Array.isArray(o?.choices))for(const c of o.choices)if(c?.finish_reason)releaseChat(c.index??0);
    const leading=(o?.type==='response.output_text.done' || o?.type==='response.completed')?releaseHeld():'';
    if(eligible(o)&&supplied(o)&&names.every(n=>replyTypes.has(n)||n==='message')) {if(!ended)pending=o;return '';}
    if(pending&&!native && object(o) && Object.keys(o).every(k=>k==='usage') && object(o.usage)){pending.usage=o.usage;return '';}
    if(!object(o))return source;
    let changed=false;
    if(Array.isArray(o.choices)){ if(pending && !o.choices.length && o.usage) {pending.usage=o.usage;return '';} native ||= o.choices.some(c=>c?.delta?.content || c?.delta?.tool_calls || c?.message?.content); changed=convert.standard(o); }
    if(o.type?.startsWith?.('response.')){
      if(o.response && Array.isArray(o.response.output)){changed=convert.standard(o.response);if(o.response.output.length)native=true;}
      if(o.item?.type==='message' && o.item.role==='assistant') {changed=convert.assistant(o.item,true)||changed;if(o.item.content?.length)native=true;}
      if(o.type==='response.output_text.delta' || o.type==='response.output_text.done') {const k=o.type.endsWith('.delta')?'delta':'text';if(token(o[k])){o[k]=convert.publicString(o[k]);changed=true;}native=true;}
      if(o.part?.type==='output_text' && token(o.part.text)) {o.part.text=convert.publicString(o.part.text);changed=true;}
    }
    if(!changed)return leading+source;
    return leading+rewrite(o);
  }
  function accept(self,text,final){
    if(!sse){pieces.push(text);if(final)self.push(document(pieces.join('')));return;}
    if(initial && text){initial=false;if(text.startsWith('﻿'))text=text.slice(1);}
    let start=0;
    if(afterCR && text){if(text.startsWith('\n')){if(afterCR==='retained')self.push('\n');else if(afterCR==='line')pieces.push('\n');start++;}afterCR=false;}
    for(let i=start;i<text.length;i++){if(text[i]!=='\r'&&text[i]!=='\n')continue;const blank=i===start&&!current;
      const split=text[i]==='\r'&&i+1===text.length;if(text[i]==='\r'&&text[i+1]==='\n')i++;
      pieces.push(text.slice(start,i+1));start=i+1;current=false;
      if(blank){const src=pieces.join('');pieces=[];const result=ordered(frame(src));if(result)self.push(result);if(split)afterCR=result===src?'retained':'skip';}
      else if(split)afterCR='line';
    }
    if(start<text.length){pieces.push(text.slice(start));current=true;}
    if(final){if(pieces.length)self.push(ordered(frame(pieces.join(''))));const last=ordered(releaseHeld()+finalize());if(last)self.push(last);}
  }
  return {contentType:stream?'text/event-stream':'application/json', transform:new Transform({transform(c,e,cb){try{accept(this,decoder.write(c),false);cb();}catch{cb(invalid());}},flush(cb){try{accept(this,decoder.end(),true);cb();}catch{cb(invalid());}}})};
}
