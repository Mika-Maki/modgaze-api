import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {normalizeUpstreams, sanitizeGroup} from '../src/admin-store.mjs';

const source = await readFile(new URL('../public/assets/js/merged-editor.js', import.meta.url),'utf8');
const {readPool} = vm.runInNewContext(source.replace(/^import .*;$/m,'').replaceAll('export function','function') + ';({readPool})', {PROTOCOL_AUTH:{chat:'bearer'}});
function fields(keys, keep = [], context = {}) {
  const values = {id:'a', name:'A', baseURL:'https://example.test/v1', protocol:'chat', keys, ...context};
  return {querySelector(s){const name = s.split('"')[1];if(name==='enabled') return {checked:true};return name in values ? {value:values[name]} : null;}, querySelectorAll(s){assert.equal(s,'[data-keep-key]:checked');return keep.map(value => ({value}));}};
}
test('creating a pool sends separate keys and identifies the upstream', () => {
  const [u] = readPool({querySelectorAll:()=>[fields(' first\n second ')]});
  assert.deepEqual(JSON.parse(JSON.stringify(u)),{id:'a',name:'A',baseURL:'https://example.test/v1',protocol:'chat',auth:'bearer',enabled:true,apiKeys:['first','second']});
});
test('pool context survives keep, edit and clear round trips', () => {
  let upstreams = [{id:'a',protocol:'chat',baseURL:'https://example.test/v1',apiKeys:['synthetic-key'],project:'project-old',organization:'org-old'}];
  for (const context of [{project:'project-old',organization:'org-old'},{project:'project-new',organization:'org-new'},{project:'',organization:''}]) {
    const group = {id:'g',type:'merged',upstreams,models:[],apiKeys:[],virtualApiKeys:[]};
    const displayed = sanitizeGroup(group,group).upstreams[0];
    const payload = JSON.parse(JSON.stringify(readPool({querySelectorAll:()=>[fields('',[displayed.apiKeys[0].id],context)]})));
    upstreams = normalizeUpstreams(payload,upstreams);
    assert.equal(upstreams[0].project,context.project || undefined);
    assert.equal(upstreams[0].organization,context.organization || undefined);
    assert.deepEqual(upstreams[0].apiKeys,['synthetic-key']);
  }
});
test('editing sends selected existing key IDs and new keys only', () => {
  const [u] = readPool({querySelectorAll:()=>[fields('replacement',['retained'])]});
  assert.deepEqual(JSON.parse(JSON.stringify(u.apiKeys)),[{id:'retained'},'replacement']);
  assert.throws(()=>readPool({querySelectorAll:()=>[fields('')]}),/API Key/);
  assert.throws(()=>readPool({querySelectorAll:()=>[]}),/上游/);
});
test('group-basic PATCH includes the edited upstream and its retained key reference', async () => {
  const js = await readFile(new URL('../public/assets/js/forms.js',import.meta.url),'utf8');
  const requests=[];
  const handler=vm.runInNewContext(js.replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"];$/gm,'').replaceAll('export async function','async function')+';handleSubmit',{app:{},readPool,FormData:class{get(n){return ({newId:'g',name:'Merged',rateMaxConcurrent:'0',rateRpm:'0'})[n];}},api:async(path,opt)=>{requests.push({path,...opt});return {group:{id:'g'}};},loadState:async()=>false,closeModal(){},toast(){}});
  const form={dataset:{form:'group-basic',group:'g',groupType:'merged'},querySelectorAll:()=>[fields('new',['old'])],querySelector:()=>({checked:true,classList:{add(){},remove(){},toggle(){}}})};
  await handler({target:{closest:()=>form},preventDefault(){}});
  assert.equal(requests[0].method,'PATCH');assert.equal(requests[0].path,'/api/groups/g');assert.deepEqual(JSON.parse(JSON.stringify(requests[0].body.upstreams[0].apiKeys)),[{id:'old'},'new']);
});

test('unsaved merged Provider discovery imports models and invalidates changed credentials', async () => {
  const listeners = {}, requests = [], values = {id:'provider-a',baseURL:'https://provider.test',keys:'first-key\nsecond-key',protocol:'chat',auth:'x-api-key',project:'proj',organization:'org',enabled:''};
  const panel = {innerHTML:'',textContent:''}, button = {}, area = {value:''}, type = {value:'merged',addEventListener(){}};
  const row = {isConnected:true,querySelector(s){if(s==='[data-pool-catalog]')return panel;if(s==='[data-pool-discover]')return button;const name=s.match(/data-field="(.*?)"/)?.[1];return {value:values[name],checked:true};},querySelectorAll(){return [{value:'model-a'}];}};
  const form = {discoveredModels:new Map(),querySelector:s=>s==='[name="models"]'?area:type};
  const pool = {addEventListener:(name,fn)=>(listeners[name] ||= []).push(fn)};
  const mount = vm.runInNewContext(source.replace(/^import .*;$/m,'').replaceAll('export function','function')+';mountDraftPoolDiscovery',{AbortController,PROTOCOL_AUTH:{chat:'bearer'},PROTOCOL_LABEL:{chat:'Chat'},esc:String,api:async(path,options)=>{requests.push({path,body:options.body});return {models:[{id:'model-a',contextWindow:64000,input:['text','image']}],metadataSource:'upstream'};}});
  mount(form,pool);
  const target = {closest:s=>s==='[data-pool-row]'?row:s==='[data-pool-discover]'?button:null};
  for(const fn of listeners.click)fn({target});
  await form.preparePoolDiscovery();
  assert.equal(area.value,'model-a');
  assert.deepEqual(JSON.parse(JSON.stringify(form.discoveredModels.get('model-a'))),{id:'model-a',metadataSource:'upstream',supportedProtocols:['chat'],contextWindow:64000,input:['text','image'],upstreamIds:['provider-a']});
  assert.deepEqual(JSON.parse(JSON.stringify(requests[0].body)),{baseURL:'https://provider.test',upstreamApiKey:'first-key',protocols:['chat'],auth:'x-api-key',project:'proj',organization:'org'});
  for(const fn of listeners.input)fn({target:{dataset:{field:'keys'},closest:()=>row}});
  assert.equal(area.value,''); assert.equal(form.discoveredModels.size,0);
});


test('existing pool editor omits draft discovery controls while creation includes them', () => {
  const {poolEditor} = vm.runInNewContext(source.replace(/^import .*;$/m,'').replaceAll('export function','function') + ';({poolEditor})', {PROTOCOLS:['chat'],PROTOCOL_LABEL:{chat:'Chat'},PROTOCOL_AUTH:{chat:'bearer'},esc:String});
  assert.match(poolEditor(), /data-pool-discover/);
  assert.doesNotMatch(poolEditor([{id:'saved',protocol:'chat'}]), /data-pool-discover|data-pool-catalog/);
});
