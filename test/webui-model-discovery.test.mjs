import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

async function browserModule(path, bindings = {}) {
  const source = await readFile(new URL('../public/assets/js/' + path, import.meta.url), 'utf8');
  const names = [...source.matchAll(/export\s*\{([^}]+)\};/g)].flatMap(match => match[1].split(',').map(name => name.trim()));
  names.push(...[...source.matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g)].map(match => match[1]));
  const script = source.replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"];[ \t]*$/gm, '')
    .replace(/export\s*\{[^}]+\};/g, '').replace(/export\s+(?=(?:async\s+)?function)/g, '');
  return vm.runInNewContext(script + '\n;({' + names.join(',') + '});', bindings, { filename: path });
}
const plain = value => JSON.parse(JSON.stringify(value));
const flush = async () => { for (let i = 0; i !== 12; i++) await Promise.resolve(); };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const classList = () => ({ add() {}, remove() {}, toggle() {} });

async function harness(discover = async () => ({ models: [], protocols: [] }), initial = {}) {
  const core = await browserModule('core.js', { document: { querySelector() {}, querySelectorAll: () => [] } });
  const fields = Object.fromEntries(Object.entries({
    id: 'demo', name: '', baseURL: 'https://one.example/v1', upstreamApiKey: 'sk-one',
    models: '', contextWindow: '', maxOutputTokens: '', rateMaxConcurrent: '0', rateRpm: '0',
    ...initial,
  }).map(([name, value]) => [name, { name, value, dataset: {} }]));
  fields.autoDiscover = { name: 'autoDiscover', checked: true, dataset: {} };
  const protocols = core.PROTOCOLS.map(value => ({ name: 'protocols', value, checked: value === 'chat', dataset: {} }));
  const status = { textContent: '' };
  const preview = { innerHTML: '', setAttribute() {} };
  const refresh = { disabled: false, classList: classList() };
  const error = { textContent: '', classList: classList() };
  const submit = { disabled: false, classList: classList() };
  const listeners = new Map(), timers = new Map(), requests = [];
  let timerId = 0;
  const form = {
    dataset: { form: 'create-group' },
    querySelector(selector) {
      if (selector === '[data-discovery-status]') return status;
      if (selector === '[data-discovery-preview]') return preview;
      if (selector === '[data-discovery-refresh]') return refresh;
      if (selector === '.form-error') return error;
      if (selector === '[type="submit"]') return submit;
      const name = selector.match(/^\[name="([^"]+)"\]$/)?.[1];
      return fields[name] || null;
    },
    querySelectorAll: () => protocols,
    addEventListener: (name, listener) => listeners.set(name, listener),
    removeEventListener: name => listeners.delete(name),
  };
  const api = async (path, options) => {
    requests.push(plain({ path, ...options }));
    if (path === '/api/groups/discover') return await discover(options.body, options.signal);
    return { group: { id: 'demo', models: options.body.models || [] } };
  };
  const discovery = await browserModule('model-discovery.js', {
    ...core, api, URL, AbortController,
    setTimeout: callback => { const id = ++timerId; timers.set(id, callback); return id; },
    clearTimeout: id => timers.delete(id),
  });
  const dispose = discovery.mountGroupDiscovery(form);
  const forms = await browserModule('forms.js', {
    ...core, api,
    FormData: class {
      get(name) { return fields[name]?.value ?? null; }
      getAll(name) { return name === 'protocols' ? protocols.filter(input => input.checked).map(input => input.value) : []; }
    },
    loadState: async () => false, closeModal() {}, toast() {}, showOffline() {}, navigate() {},
  });
  return {
    fields, form, status, preview, refresh, protocols, requests, error, dispose, timers,
    change: (name, value) => { fields[name].value = value; listeners.get('input')?.({ target: fields[name] }); },
    toggleAuto: checked => { fields.autoDiscover.checked = checked; listeners.get('change')?.({target:fields.autoDiscover}); },
    protocolChange: () => listeners.get('change')?.({ target: protocols[0] }),
    changeType: value => {fields.type.value=value;listeners.get('change')({target:fields.type});},
    tick: async () => { const pending = [...timers.values()]; timers.clear(); for (const callback of pending) callback(); await flush(); },
    submit: () => forms.handleSubmit({ target: { closest: () => form }, preventDefault() {} }),
    select: mode => listeners.get('click')({ target: { closest: selector => selector === '[data-discovery-select]' ? { dataset: { discoverySelect: mode } } : null } }),
  };
}

const catalog = {
  models: [
    { id: 'alpha', name: '<img src=x onerror=alert(1)>', contextWindow: 128000, maxOutputTokens: 8192, input: ['text', 'image'], reasoningEfforts: { low: null, high: 'high' }, availableReasoningEfforts: ['low', 'high'], protocols: ['chat', 'responses'], defaults: { chat: { injected: true } }, reasoningPreset: 'openai-standard' },
    { id: 'beta', contextWindow: 200000, maxOutputTokens: 16000, protocols: ['responses'] },
  ],
  protocols: ['chat', 'responses'], warnings: [],
};

test('switching to merged aborts discovery and rejects a late catalog response',async()=>{
  const pending=deferred();let signal;
  const h=await harness((body,s)=>{signal=s;return pending.promise;},{type:'standard',models:'manual'});
  await h.tick();assert.equal(signal.aborted,false);
  h.changeType('merged');assert.equal(signal.aborted,true);
  pending.resolve(catalog);await flush();assert.equal(h.fields.models.value,'');assert.equal(h.form.discoveredModels.size,0);
});
test('merged probe options respect enabled bindings; ordinary probes follow configured routes',async()=>{
  const core=await browserModule('core.js',{document:{querySelector(){},querySelectorAll:()=>[]}});
  const feature=await browserModule('model-discovery.js',core);
  const enabled=(group,model)=>Array.from(feature.renderModelProtocolFields(group,model).matchAll(/name="probeProtocol" value="([^"]+)" ([^>]*)>/g)).filter(m=>!m[2].includes('disabled')).map(m=>m[1]);
  const group={type:'merged',upstreams:[{id:'a',protocol:'chat'},{id:'b',protocol:'messages',enabled:false},{id:'c',protocol:'google'}]};
  assert.deepEqual(enabled(group,{upstreamIds:['a','b']}),['chat']);assert.deepEqual(enabled(group,{}),['chat','google']);assert.deepEqual(enabled({routes:{responses:{}}},{routes:{images:{}}}),['responses','images']);
});

test('automatic discovery previews escaped metadata and group creation persists each selected model capability', async () => {
  const h = await harness(async () => catalog);
  await h.tick();
  assert.equal(h.fields.models.value, 'alpha\nbeta');
  assert.equal(h.requests.length, 1);
  assert.match(h.preview.innerHTML, /128000/);
  assert.match(h.preview.innerHTML, /&lt;img/);
  assert.doesNotMatch(h.preview.innerHTML, /<img|sk-one/);
  await h.submit();
  assert.equal(h.error.textContent, '');
  assert.equal(h.requests.length, 2, 'saving must reuse the successful discovery');
  const body = h.requests[1].body;
  assert.deepEqual(Object.keys(body.routes), ['chat', 'responses']);
  assert.deepEqual(body.models.map(model => model.contextWindow), [128000, 200000]);
  assert.deepEqual(body.models[0].reasoningEfforts, { low: null, high: 'high' });
  assert.deepEqual(body.models[0].availableReasoningEfforts, ['low', 'high']);
  assert.deepEqual(body.models[0].input, ['text', 'image']);
  assert.deepEqual(body.models[0].supportedProtocols, ['chat', 'responses']);
  assert.equal(body.models[0].metadataSource, 'upstream /v1/models');
  assert.equal(body.models[0].reasoningPreset, undefined, 'upstream declarations must not opt in to a local preset');
  assert.equal(body.models[0].defaults, undefined, 'discovery must not import upstream execution defaults');
});

test('manual model selection, deduplication and explicit context overrides survive discovery and save', async () => {
  const h = await harness(async () => catalog, { models: 'beta\nmanual\nbeta', contextWindow: '64000' });
  await h.submit();
  assert.equal(h.error.textContent, '');
  const models = h.requests.at(-1).body.models;
  assert.deepEqual(models.map(model => model.id), ['beta', 'manual']);
  assert.deepEqual(models.map(model => model.contextWindow), [64000, 64000]);
  assert.equal(models[0].maxOutputTokens, 16000);
  assert.equal(models[1].maxOutputTokens, undefined);
});

test('submit awaits discovery once and reads the current edited selection after the response', async () => {
  const pending = deferred();
  const h = await harness(() => pending.promise);
  await h.tick();
  const saving = h.submit();
  await flush();
  assert.equal(h.requests.length, 1);
  h.change('models', 'beta');
  pending.resolve(catalog);
  await saving;
  assert.equal(h.error.textContent, '');
  assert.deepEqual(h.requests.at(-1).body.models.map(model => model.id), ['beta']);
  assert.equal(h.requests.at(-1).body.models[0].contextWindow, 200000);
});

test('late results from old credentials cannot overwrite a newer discovery or complete an old submit', async () => {
  const pending = deferred();
  const h = await harness(body => body.baseURL.includes('one.') ? pending.promise : Promise.resolve({ models: [{ id: 'new', contextWindow: 1000 }], protocols: [] }));
  const old = h.form.prepareModelDiscovery();
  h.change('baseURL', 'https://two.example/v1');
  assert.equal(h.fields.upstreamApiKey.value, '');
  h.change('upstreamApiKey', 'sk-two');
  await h.form.prepareModelDiscovery();
  pending.resolve(catalog);
  await assert.rejects(old, /上游信息已变化/);
  assert.equal(h.fields.models.value, 'new');
  assert.deepEqual([...h.form.discoveredModels.keys()], ['new']);
  assert.equal(h.form.discoveredModels.get('new').contextWindow, 1000);
});

test('closing a pending form discards results and prevents a queued submit', async () => {
  const pending = deferred();
  const h = await harness(() => pending.promise);
  const saving = h.submit();
  await flush();
  h.dispose();
  pending.resolve(catalog);
  await saving;
  assert.equal(h.requests.length, 1);
  assert.equal(h.form.discoveredModels.size, 0);
  assert.match(h.error.textContent, /已取消/);
});

test('discovery failure leaves a usable manual path and never invents missing metadata', async () => {
  const h = await harness(async () => { throw new Error('HTTP 429'); }, { models: 'manual' });
  await h.submit();
  assert.equal(h.error.textContent, '');
  assert.match(h.status.textContent, /HTTP 429/);
  assert.deepEqual(h.requests.at(-1).body.models, [{ id: 'manual' }]);
  const manual = await harness(async () => { throw new Error('must not fetch'); }, { models: 'manual' });
  manual.fields.autoDiscover.checked = false;
  await manual.submit();
  assert.equal(manual.requests.length, 1);
  assert.equal(manual.requests[0].path, '/api/groups');
});

test('changing routing choices after discovery preserves metadata and respects the manual protocols', async () => {
  const h = await harness(async () => catalog);
  await h.tick();
  h.protocols[1].checked = false;
  h.protocolChange();
  await h.submit();
  assert.equal(h.error.textContent, '');
  assert.equal(h.requests.length, 2);
  assert.deepEqual(Object.keys(h.requests.at(-1).body.routes), ['chat']);
  assert.equal(h.requests.at(-1).body.models[0].contextWindow, 128000);
});

test('selection controls preserve manually added model IDs and an empty selection is not silently refilled', async () => {
  const h = await harness(async () => catalog);
  await h.tick();
  h.change('models', 'alpha\nbeta\nmanual');
  h.select('none');
  assert.equal(h.fields.models.value, 'manual');
  h.select('all');
  assert.equal(h.fields.models.value, 'manual\nalpha\nbeta');
  h.change('models', '');
  await h.submit();
  assert.match(h.error.textContent, /至少添加一个模型/);
  assert.equal(h.requests.length, 1);
});

test('silent credential changes cannot save stale imported capabilities when automatic discovery is off', async () => {
  const h = await harness(async () => catalog, { models: 'alpha' });
  await h.tick();
  h.fields.upstreamApiKey.value = 'sk-two';
  h.fields.autoDiscover.checked = false;
  await h.submit();
  assert.equal(h.error.textContent, '');
  assert.deepEqual(h.requests.at(-1).body.models, [{ id: 'alpha' }]);
});

test('model dialog mounts the mapping editor and keeps protocol defaults in collapsed advanced settings', async () => {
  const core = await browserModule('core.js', { document: { querySelector() {}, querySelectorAll: () => [] } });
  const reasoning = await browserModule('reasoning.js', core);
  let modal, mounted;
  const dialogs = await browserModule('dialogs.js', {
    ...core, ...reasoning, ...await browserModule('model-discovery.js', core),
    mountModelCatalog() {},
    openModal: options => { modal = options; },
    mountReasoningEditor: form => { mounted = form; },
  });
  dialogs.openModelModal({ id: 'g', routes: {} }, { id: 'alpha', reasoningEfforts: { low: 'low', high: 'high' }, supportedProtocols: ['responses'] });
  assert.match(modal.body, /思考等级映射/);
  assert.doesNotMatch(modal.body, /name="reasoningEfforts"|reasoningEfforts JSON/);
  assert.match(modal.body, /<details class="field span-2"><summary class="field-hint">高级设置/);
  assert.match(modal.body, /模型可用协议/);
  assert.match(modal.body, /<details class="field span-2"><summary>主动实测协议（可能收费）<\/summary>[\s\S]*?name="probeProtocol"[\s\S]*?<\/details>/);
  const form = {};
  modal.onMount({ querySelector: () => form });
  assert.equal(mounted, form);
});

test('changing origin never reuses the old key; hand-selected protocol survives new credentials', async () => {
  const h = await harness(async () => catalog);
  await h.tick();
  h.protocols.forEach(c => { c.checked = c.value === 'google'; }); h.protocolChange();
  h.change('baseURL','https://two.example/v1'); await h.tick();
  assert.equal(h.fields.upstreamApiKey.value,''); assert.equal(h.requests.length,1);
  h.change('upstreamApiKey','sk-two'); await h.submit();
  const request = h.requests.at(-2); assert.deepEqual(request.body.protocols,['google']);
  assert.equal(request.body.upstreamApiKey,'sk-two'); assert.deepEqual(h.requests.at(-1).body.routes,{google:{baseURL:'https://two.example/v1',auth:'x-goog-api-key'}});
});

test('manual mode drops pending results and saves immediately; discovered commas remain literal', async () => {
  const pending = deferred(); const h = await harness(() => pending.promise);
  await h.tick(); h.toggleAuto(false); h.change('models','vendor/one,two'); await h.submit();
  assert.deepEqual(h.requests.at(-1).body.models,[{id:'vendor/one,two'}]);
  pending.resolve(catalog); await flush(); assert.equal(h.form.discoveredModels.size,0);
  const found = await harness(async () => ({models:[{id:'vendor/one,two',maxInputTokens:123}]}));
  await found.submit(); assert.deepEqual(found.requests.at(-1).body.models,[{id:'vendor/one,two',maxInputTokens:123,metadataSource:'upstream /v1/models'}]);
});

async function modelHarness(call, editing = false, overrides = {}) {
  const core = await browserModule('core.js',{document:{querySelector(){},querySelectorAll:()=>[]}});
  const requests=[], confirms=[], signals=[], listeners={}, nodes={}, fields={}; let allow=true;
  for(const name of ['catalogProtocol','catalogModel','id','name','upstreamModel','contextWindow','maxInputTokens','maxOutputTokens','input','inheritProtocols']) fields[name]={name,value:'',dataset:{},checked:false};
  fields.catalogProtocol.value='google'; fields.inheritProtocols.checked=true;
  const choices = core.PROTOCOLS.map(value=>({value,checked:false})), probes = core.PROTOCOLS.map(value=>({value,checked:false,disabled:!['google','images'].includes(value)}));
  nodes['[data-catalog-panel]'] = { hidden: !editing, style: { display: editing ? '' : 'none' } };
  const form={dataset:{form:'model',group:'demo',modelId:editing?'alias':''},querySelector(s){const name=s.match(/^\[name="([^"]+)"\]$/)?.[1]; if(name) return fields[name]||null; return nodes[s] ||= {textContent:'',innerHTML:'',classList:classList()};},querySelectorAll:s=>s.includes('probeProtocol')?probes:choices,addEventListener:(key,fn)=>listeners[key]=fn,removeEventListener:key=>delete listeners[key]};
  const api=async(path,options)=>{requests.push(plain({path,body:options.body}));signals.push(options.signal);return call(path,options.body);};
  const feature=await browserModule('model-discovery.js',{...core,AbortController,api,window:{confirm:text=>{confirms.push(text);return allow;}},renderReasoningEditor:m=>JSON.stringify(m),mountReasoningEditor(){}});
  const group={id:'demo',routes:{google:{},images:{}},models:[],...overrides};
  const html=feature.renderModelCatalog(group,editing?{id:'alias'}:null) + feature.renderModelProtocolFields(group,editing?{id:'alias'}:null); const close=feature.mountModelCatalog(form, group);
  const forms=await browserModule('forms.js',{...core,api,findGroup:()=>group,closeModal(){},loadState:async()=>false,toast(){},reasoningFromForm:()=>({}),FormData:class{get(k){if(k==='inheritProtocols')return fields.inheritProtocols.checked?'on':null;return fields[k]?String(fields[k].value):null;} getAll(){return choices.filter(c=>c.checked).map(c=>c.value);}}});
  return {fields,choices,probes,form,html,nodes,requests,signals,confirms,close,allow:v=>allow=v,click:s=>listeners.click({target:{closest:t=>s===t?nodes[s]:null}}),change:target=>listeners.change({target}),input:target=>listeners.input({target}),save:()=>forms.handleSubmit({target:{closest:()=>form},preventDefault(){}})};
}

test('merged catalog identifies the selected upstream and clearing bindings restores pool inheritance',async()=>{
  const upstreams=['first','second'].map(id=>({id,protocol:'google'}));
  upstreams.push({id:'paused',protocol:'google',enabled:false});
  const h=await modelHarness(async()=>({models:[]}),false,{type:'merged',upstreams,routes:{}});
  assert.match(h.html,/data-upstream="second"/);
  assert.doesNotMatch(h.html,/data-upstream="paused"/);
  h.fields.catalogProtocol.selectedOptions=[{dataset:{upstream:'second'}}];
  h.click('[data-catalog-fetch]');await flush();
  assert.deepEqual(h.requests[0].body,{protocol:'google',upstreamId:'second'});
  h.fields.id.value='sample';h.choices.push({value:'second',checked:true});await h.save();
  assert.deepEqual(h.requests.at(-1).body.model.upstreamIds,['second']);
  h.choices.at(-1).checked=false;await h.save();assert.deepEqual(h.requests.at(-1).body.model.upstreamIds,[]);
});

test('saved-group discovery uses only protocol and preserves undeclared choices, including explicit none and inherit',async()=>{
  const h=await modelHarness(async p=>p.endsWith('/discover')?{models:[{id:'vendor/one,two',name:'demo',maxInputTokens:34000,reasoningEfforts:{high:'deep'},reasoningPreset:'openai-light',protocols:['google']},{id:'silent'},{id:'none',protocols:[]}]}:{});
  h.click('[data-catalog-fetch]');await flush();assert.deepEqual(h.requests[0],{path:'/api/groups/demo/discover',body:{protocol:'google'}});
  const pick=id=>{h.fields.catalogModel.value=id;h.change(h.fields.catalogModel);}; pick('vendor/one,two');
  const imported = JSON.parse(h.nodes['[data-model-reasoning]'].innerHTML);
  assert.equal(imported.reasoningPreset, null, 'selecting a catalog model should start a fresh manual draft');
  assert.deepEqual(imported.reasoningEfforts, {high:'deep'});
  assert.equal(h.fields.maxInputTokens.value,34000);assert.equal(h.fields.inheritProtocols.checked,false);assert.deepEqual(plain(h.choices.filter(c=>c.checked).map(c=>c.value)),['google']);
  await h.save();assert.equal(h.requests.at(-1).body.model.id,'vendor/one,two');assert.equal(h.requests.at(-1).body.model.maxInputTokens,34000);assert.equal(h.requests.at(-1).body.model.metadataSource,'upstream /v1beta/models');assert.deepEqual(h.requests.at(-1).body.model.supportedProtocols,['google']);
  pick('silent');assert.match(h.nodes['[data-catalog-status]'].textContent,/未声明.*保留/);assert.equal(h.fields.inheritProtocols.checked,true);
  pick('none');await h.save();assert.deepEqual(h.requests.at(-1).body.model.supportedProtocols,[]);
  h.fields.inheritProtocols.checked=true;h.change(h.fields.inheritProtocols);await h.save();assert.equal(h.requests.at(-1).body.model.supportedProtocols,null);
});

test('active protocol probes require confirmation, exclude disabled routes, retain unknowns and ignore obsolete responses',async()=>{
  let pending=deferred();const h=await modelHarness(()=>pending.promise,true); h.fields.id.value='alias';h.fields.upstreamModel.value='upstream';
  assert.match(h.html,/name="probeProtocol" value="chat" disabled/);assert.doesNotMatch(h.html,/name="probeProtocol" value="images"[^>]*checked/);
  for(const c of h.probes)c.checked=true; h.choices.find(c=>c.value==='images').checked=true;
  h.allow(false);h.click('[data-probe-run]');assert.equal(h.requests.length,0);assert.match(h.confirms.at(-1),/1 张图/);
  h.allow(true);h.click('[data-probe-run]');assert.deepEqual(h.requests[0],{path:'/api/groups/demo/probe-protocols',body:{model:'alias',upstreamModel:'upstream',protocols:['images','google']}});
  h.fields.id.value='other';h.input(h.fields.id);assert.equal(h.signals[0].aborted,true);const result={protocols:['google'],results:[{protocol:'google',state:'supported',message:'ok'},{protocol:'images',state:'unknown',message:'timeout'}]};pending.resolve(result);await flush();assert.equal(h.choices.find(c=>c.value==='google').checked,false);
  pending=deferred();h.click('[data-probe-run]');pending.resolve(result);await flush();assert.equal(h.fields.inheritProtocols.checked,false);assert.match(h.nodes['[data-probe-status]'].textContent,/未知/);
  await h.save();assert.deepEqual(h.requests.at(-1).body.supportedProtocols,['images','google']);
  h.click('[data-catalog-fetch]');const last=h.signals.at(-1);h.close();assert.equal(last.aborted,true);
});

test('add-model dialog offers upstream autofill before manual fields and leaves edit protocol tools available', async () => {
  const core = await browserModule('core.js', { document: { querySelector() {}, querySelectorAll: () => [] } });
  const reasoning = await browserModule('reasoning.js', core);
  const discovery = await browserModule('model-discovery.js', core);
  let modal;
  const dialogs = await browserModule('dialogs.js', { ...core, ...reasoning, ...discovery, openModal: options => { modal = options; } });
  const group = { id: 'saved', routes: { chat: {}, google: {} } };
  dialogs.openModelModal(group);
  assert.match(modal.body, /name="modelSource" value="manual"/);
  assert.match(modal.body, /name="modelSource" value="upstream" checked> 从上游获取并自动填入/);
  assert.ok(modal.body.indexOf('name="modelSource"') < modal.body.indexOf('name="id"'));
  assert.match(modal.body, /data-catalog-panel>/);
  assert.equal((modal.body.match(/name="catalogModel"/g) || []).length, 1);
  assert.equal((modal.body.match(/<legend>模型可用协议<\/legend>/g) || []).length, 1);
  assert.match(modal.body, /name="catalogProtocol"[\s\S]*?<option value="chat">[\s\S]*?<option value="google">/);

  dialogs.openModelModal(group, { id: 'existing' });
  assert.doesNotMatch(modal.body, /name="modelSource"|name="catalogModel"/);
  assert.match(modal.body, /data-catalog-fetch/);
  assert.match(modal.body, /data-probe-run/);

  dialogs.openModelModal({ id: 'no-routes', routes: {} });
  assert.match(modal.body, /name="modelSource" value="upstream" disabled/);
  assert.match(modal.body, /没有已配置的分组路由/);
  assert.doesNotMatch(modal.body, /name="catalogProtocol"/);
  assert.match(modal.body, /name="id"/);
});

test('choosing upstream loads saved-group models, autofills selected metadata and saves manual overrides', async () => {
  const model = {
    id: 'provider/<model>', name: '<b>Upstream</b>', contextWindow: 128000,
    maxInputTokens: 120000, maxOutputTokens: 8000, input: ['text', 'image'],
    reasoningEfforts: { low: 'fast', high: 'deep' }, protocols: ['google'],
    defaults: { google: { temperature: 0.9 } },
  };
  const h = await modelHarness(async path => path.endsWith('/discover') ? { models: [model], metadataSource: 'upstream custom catalog' } : {});
  assert.equal(h.requests.length, 0, 'opening manual mode must not call upstream');
  h.fields.name.value = 'Manual draft';
  h.change({ name: 'modelSource', value: 'upstream' });
  assert.equal(h.nodes['[data-catalog-panel]'].hidden, false);
  assert.equal(h.nodes['[data-catalog-fetch]'].disabled, true);
  await flush();
  assert.deepEqual(h.requests, [{ path: '/api/groups/demo/discover', body: { protocol: 'google' } }]);
  assert.equal(h.fields.name.value, 'Manual draft', 'fetching alone must not replace the draft');
  assert.match(h.fields.catalogModel.innerHTML, /provider\/&lt;model&gt;/);
  assert.match(h.fields.catalogModel.innerHTML, /&lt;b&gt;Upstream&lt;\/b&gt;/);
  h.fields.id.value = model.id;
  h.input(h.fields.id);
  assert.equal(h.fields.catalogModel.value, '', 'typing an ID must still allow selecting it to autofill');
  assert.equal(h.fields.name.value, 'Manual draft');
  h.fields.catalogModel.value = model.id;
  h.change(h.fields.catalogModel);
  for (const name of ['id', 'name', 'contextWindow', 'maxInputTokens', 'maxOutputTokens']) assert.equal(h.fields[name].value, model[name]);
  assert.equal(h.fields.input.value, 'text, image');
  assert.equal(h.fields.upstreamModel.value, '');
  assert.deepEqual(JSON.parse(h.nodes['[data-model-reasoning]'].innerHTML).reasoningEfforts, model.reasoningEfforts);
  assert.match(h.nodes['[data-catalog-status]'].textContent, /已自动填入/);
  h.fields.name.value = 'My display name';
  h.fields.maxOutputTokens.value = '4096';
  await h.save();
  const saved = h.requests.at(-1);
  assert.equal(saved.path, '/api/groups/demo/models');
  assert.equal(saved.body.model.id, model.id);
  assert.equal(saved.body.model.name, 'My display name');
  assert.equal(saved.body.model.contextWindow, 128000);
  assert.equal(saved.body.model.maxInputTokens, 120000);
  assert.equal(saved.body.model.maxOutputTokens, 4096);
  assert.deepEqual(saved.body.model.input, ['text', 'image']);
  assert.deepEqual(saved.body.model.supportedProtocols, ['google']);
  assert.equal(saved.body.model.metadataSource, 'upstream custom catalog');
  assert.equal(saved.body.model.defaults, null, 'upstream execution defaults must not be imported');
});

test('upstream selection clears absent capabilities and manual mode keeps the filled draft', async () => {
  const h = await modelHarness(async () => ({ models: [
    { id: 'full', name: 'Full', contextWindow: 200, maxInputTokens: 150, maxOutputTokens: 50, input: ['image'], reasoningEfforts: ['high'] },
    { id: 'minimal' },
  ] }));
  h.change({ name: 'modelSource', value: 'upstream' });
  await flush();
  for (const id of ['full', 'minimal']) {
    h.fields.catalogModel.value = id;
    h.change(h.fields.catalogModel);
  }
  for (const name of ['name', 'contextWindow', 'maxInputTokens', 'maxOutputTokens', 'input']) assert.equal(h.fields[name].value, '');
  assert.equal(JSON.parse(h.nodes['[data-model-reasoning]'].innerHTML).reasoningEfforts, undefined);
  h.change({ name: 'modelSource', value: 'manual' });
  assert.equal(h.nodes['[data-catalog-panel]'].hidden, true);
  assert.equal(h.nodes['[data-catalog-panel]'].style.display, 'none');
  assert.equal(h.fields.id.value, 'minimal');
  assert.equal(h.requests.length, 1);
});

test('manual mode, changing routes and closing discard obsolete upstream responses', async () => {
  const pending = [];
  const h = await modelHarness(() => { const next = deferred(); pending.push(next); return next.promise; });
  h.fields.id.value = 'manual-draft';
  h.change({ name: 'modelSource', value: 'upstream' });
  h.change({ name: 'modelSource', value: 'manual' });
  assert.equal(h.signals[0].aborted, true);
  pending[0].resolve({ models: [{ id: 'stale-manual' }] });
  await flush();
  assert.equal(h.fields.catalogModel.disabled, true);
  assert.equal(h.fields.id.value, 'manual-draft');
  assert.equal(h.nodes['[data-catalog-status]'].textContent, '');

  h.change({ name: 'modelSource', value: 'upstream' });
  h.fields.catalogProtocol.value = 'images';
  h.change(h.fields.catalogProtocol);
  assert.equal(h.signals[1].aborted, true);
  assert.deepEqual(h.requests[2].body, { protocol: 'images' });
  pending[2].resolve({ models: [{ id: 'current-route' }] });
  await flush();
  pending[1].resolve({ models: [{ id: 'stale-route' }] });
  await flush();
  assert.match(h.fields.catalogModel.innerHTML, /current-route/);
  assert.doesNotMatch(h.fields.catalogModel.innerHTML, /stale/);
  h.click('[data-catalog-fetch]');
  h.close();
  assert.equal(h.signals[3].aborted, true);
  pending[3].resolve({ models: [{ id: 'stale-closed' }] });
  await flush();
  assert.doesNotMatch(h.fields.catalogModel.innerHTML, /stale/);
  assert.equal(h.fields.id.value, 'manual-draft');
});

test('upstream errors allow retry, empty lists allow manual input and changed identities drop source attribution', async () => {
  let attempt = 0;
  const h = await modelHarness(async () => {
    attempt++;
    if (attempt === 1) throw new Error('获取上游模型失败（HTTP 429）');
    return { models: attempt === 2 ? [] : [{ id: 'upstream', contextWindow: 100 }] };
  });
  h.fields.id.value = 'draft';
  h.change({ name: 'modelSource', value: 'upstream' });
  await flush();
  assert.match(h.nodes['[data-catalog-status]'].textContent, /HTTP 429.*仍可手动填写/);
  assert.equal(h.nodes['[data-catalog-fetch]'].disabled, false);
  assert.equal(h.fields.id.value, 'draft');
  h.click('[data-catalog-fetch]');
  await flush();
  assert.match(h.nodes['[data-catalog-status]'].textContent, /未返回可用模型/);
  assert.equal(h.fields.catalogModel.disabled, true);
  h.click('[data-catalog-fetch]');
  await flush();
  h.fields.catalogModel.value = 'upstream';
  h.change(h.fields.catalogModel);
  h.fields.upstreamModel.value = 'upstream';
  h.fields.id.value = 'alias';
  h.input(h.fields.id);
  assert.equal(h.form.dataset.catalogSource, 'upstream /v1beta/models', 'an alias for the same upstream retains attribution');
  h.fields.upstreamModel.value = 'another-model';
  h.input(h.fields.upstreamModel);
  assert.equal(h.form.dataset.catalogSource, undefined);
  assert.equal(h.fields.catalogModel.value, '');
  assert.equal(h.fields.contextWindow.value, 100, 'manual drafts must remain editable');
});


test('successful probe preserves every inherited configured protocol', async () => {
  const h = await modelHarness(async () => ({protocols:['google'],results:[{protocol:'google',state:'supported'}]}), true);
  h.fields.id.value = 'alias';
  h.probes.find(c => c.value === 'google').checked = true;
  h.click('[data-probe-run]'); await flush();
  assert.equal(h.fields.inheritProtocols.checked, false);
  assert.deepEqual(plain(h.choices.filter(c => c.checked).map(c => c.value)), ['images','google']);
});

test('manual protocol selection survives a later undeclared catalog model', async () => {
  const h = await modelHarness(async () => ({models:[{id:'a',protocols:['google']},{id:'b'}]}));
  h.click('[data-catalog-fetch]'); await flush();
  h.fields.catalogModel.value = 'a'; h.change(h.fields.catalogModel);
  const images = h.choices.find(c => c.value === 'images'); images.checked = true; h.change(images);
  h.fields.catalogModel.value = 'b'; h.change(h.fields.catalogModel);
  assert.equal(h.fields.inheritProtocols.checked, false);
  assert.equal(images.checked, true);
});

test('bulk provider catalog automatically imports capability, protocol and source binding', async () => {
  const core = await browserModule('core.js',{document:{querySelector(){},querySelectorAll:()=>[]}});
  const nodes = {}, listeners = {}, requests = [];
  const route = {value:'google',selectedOptions:[{dataset:{upstream:'provider-b'}}]};
  const area = {value:''};
  const checks = [{dataset:{bulkId:'model-x'},checked:true}];
  const protocols = [{dataset:{model:'model-x',bulkProtocol:'google'},checked:true}];
  const panel = {innerHTML:'',querySelectorAll:s => s.includes('bulk-id') ? checks : protocols};
  const form = {querySelector:s => s==='[name="catalogProtocol"]' ? route : s==='[name="models"]' ? area : s==='[data-bulk-catalog]' ? panel : nodes[s] ||= {},addEventListener:(k,v)=>listeners[k]=v,removeEventListener(){}};
  const feature = await browserModule('model-discovery.js',{...core,AbortController,api:async(path,opts)=>{requests.push(opts.body); return {models:[{id:'model-x',contextWindow:12345,input:['text','image'],protocols:['google']}],metadataSource:'provider'};}});
  const dispose = feature.mountBulkCatalog(form,{id:'g',type:'merged',upstreams:[{id:'provider-b',protocol:'google'}]});
  await flush();
  assert.deepEqual(plain(requests),[{protocol:'google',upstreamId:'provider-b'}]);
  assert.equal(area.value,'model-x');
  assert.deepEqual(plain(form.discoveredModels.get('model-x')),{id:'model-x',metadataSource:'provider',contextWindow:12345,input:['text','image'],supportedProtocols:['google'],upstreamIds:['provider-b']});
  assert.match(panel.innerHTML,/data-bulk-protocol="google"/);
  dispose();
});
