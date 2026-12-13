import {api, esc, zstdRequestFields, readZstdRequest, PROTOCOLS, PROTOCOL_LABEL, PROTOCOL_AUTH} from './core.js';

function row(u = {}, discover = true) {
  const input = (field, title, val, required = false) => '<label class="field">' + title + '<input class="input" data-field="' + field + '" value="' + esc(val || '') + '"' + (required ? ' required' : '') + (field === 'id' && u.id ? ' readonly' : '') + '></label>';
  return '<fieldset data-pool-row class="form-grid two"><legend>上游</legend>' + input('id','上游 ID',u.id,true) + input('name','名称',u.name) + input('baseURL','Base URL',u.baseURL,true) + input('project','OpenAI Project（留空清除）',u.project) + input('organization','OpenAI Organization（留空清除）',u.organization) + '<label class="field">协议<select class="select" data-field="protocol">' + PROTOCOLS.map(p => '<option value="' + p + '"' + (u.protocol === p ? ' selected' : '') + '>' + PROTOCOL_LABEL[p] + '</option>').join('') + '</select></label>' + '<label class="field">鉴权<select class="select" data-field="auth">' + ['', 'bearer','x-api-key','x-goog-api-key'].map(a => '<option value="' + a + '"' + (a && a === u.auth && a !== PROTOCOL_AUTH[u.protocol] ? ' selected' : '') + '>' + (a || '跟随协议') + '</option>').join('') + '</select></label><label class="checkbox-row"><input type="checkbox" data-field="enabled"' + (u.enabled !== false ? ' checked' : '') + '> 启用上游</label>' +
    zstdRequestFields(u.zstdRequest, { override: true, prefix: 'pool_' }) +
    (u.apiKeys || []).map(k => '<label class="checkbox-row"><input type="checkbox" data-keep-key value="' + esc(k.id) + '" checked> 保留 ' + esc(k.masked) + '</label>').join('') + '<label class="field span-2">新增 API Key（每行一个）<textarea class="textarea" autocomplete="off" data-field="keys"></textarea></label>' + (discover ? '<button class="btn" type="button" data-pool-discover>获取此 Provider 模型</button><div class="field span-2" data-pool-catalog></div>' : '') + '<button class="btn" type="button" data-remove-upstream>移除上游</button></fieldset>';
}
export function poolEditor(upstreams) {
  return '<section class="field span-2" data-pool-editor><label>共享上游池</label><div data-pool-rows>' + (upstreams || [{}]).map(u => row(u, !upstreams)).join('') + '</div><button class="btn" type="button" data-add-upstream>添加上游</button></section>';
}
export function mountPool(form) {
  const pool = form.querySelector('[data-pool-editor]');
  pool.addEventListener('click', e => {
    if (e.target.closest('[data-add-upstream]')) pool.querySelector('[data-pool-rows]').insertAdjacentHTML('beforeend', row({}, Boolean(form.querySelector('[name="type"]'))));
    if (e.target.closest('[data-remove-upstream]')) e.target.closest('[data-pool-row]').remove();
  });
  const type = form.querySelector('[name="type"]');
  if (!type) return;
  const fields = ['baseURL','protocols','upstreamApiKey','autoDiscover'].map(n => form.querySelector('[name="' + n + '"]').closest('.field')).concat(form.querySelector('[data-discovery-preview]'));
  function toggle(el, enabled) {
    el.style.display = enabled ? '' : 'none';
    for (const control of el.querySelectorAll('input,select,textarea,button')) {
      control.disabled = !enabled || (control.hasAttribute('data-zstd-level') &&
        control.closest('[data-zstd-fields]').querySelector('[data-zstd-mode]').value !== 'on');
    }
  }
  function update() { const merged = type.value === 'merged'; toggle(pool,merged); fields.forEach(el => toggle(el,!merged)); }
  type.addEventListener('change', update); update();
  mountDraftPoolDiscovery(form, pool);
}
export function readPool(form) {
  const upstreams = Array.from(form.querySelectorAll('[data-pool-row]'), r => {
    const get = n => r.querySelector('[data-field="' + n + '"]')?.value.trim();
    const apiKeys = [...Array.from(r.querySelectorAll('[data-keep-key]:checked'), c => ({id:c.value})), ...get('keys').split(/\r?\n/).map(s => s.trim()).filter(Boolean)];
    if (!apiKeys.length) throw new Error('每个上游至少需要一个 API Key');
    return {
      id: get('id'), name: get('name'), protocol: get('protocol'), baseURL: get('baseURL'),
      project: get('project'), organization: get('organization'), auth: get('auth') || PROTOCOL_AUTH[get('protocol')],
      enabled: r.querySelector('[data-field="enabled"]').checked, apiKeys,
      zstdRequest: readZstdRequest(r, 'pool_'),
    };
  });
  if (!upstreams.length) throw new Error('至少添加一个上游');
  return upstreams;
}

function mountDraftPoolDiscovery(form, pool) {
  const drafts = new Map();
  const area = form.querySelector('[name="models"]');
  const type = form.querySelector('[name="type"]');
  let pending = new Set();
  function sync() {
    const models = new Map();
    for (const [row, draft] of drafts) {
      if (!row.isConnected || row.querySelector('[data-field="enabled"]').checked === false) continue;
      for (const check of row.querySelectorAll('[data-pool-model]:checked')) {
        const m = draft.models.get(check.value); if (!m) continue;
        const previous = models.get(m.id);
        models.set(m.id, previous ? {...previous, upstreamIds:[...new Set([...previous.upstreamIds, draft.id])], supportedProtocols:[...new Set([...previous.supportedProtocols,...m.supportedProtocols])]} : {...m, upstreamIds:[draft.id]});
      }
    }
    const manual = area.value.split(/\r?\n/).filter(id => id.trim() && !form.discoveredModels?.has(id.trim()));
    form.discoveredModels = models; area.value = [...new Set([...manual, ...models.keys()])].join('\n');
  }
  function invalidate(row) {
    const old = drafts.get(row); old?.controller.abort(); drafts.delete(row);
    row.querySelector('[data-pool-catalog]').innerHTML = '';
    row.querySelector('[data-pool-discover]').disabled = false;
    sync();
  }
  async function discover(row) {
    invalidate(row);
    const get = n => row.querySelector('[data-field="' + n + '"]').value.trim();
    const panel = row.querySelector('[data-pool-catalog]'), button = row.querySelector('[data-pool-discover]');
    const id = get('id'), protocol = get('protocol'), key = get('keys').split(/\r?\n/).find(Boolean);
    if (!id || !get('baseURL') || !key) { panel.textContent = '填写上游 ID、地址和 API Key 后获取模型。'; return; }
    const controller = new AbortController(), draft = {id, controller, models:new Map()}; drafts.set(row,draft);
    button.disabled = true; panel.textContent = '正在获取模型…';
    try {
      const result = await api('/api/groups/discover', {method:'POST',body:{baseURL:get('baseURL'),upstreamApiKey:key,protocols:[protocol],auth:get('auth') || PROTOCOL_AUTH[protocol],...(get('project') ? {project:get('project')} : {}),...(get('organization') ? {organization:get('organization')} : {})},signal:controller.signal});
      if (drafts.get(row) !== draft || type.value !== 'merged') return;
      for (const m of result.models || []) {
        const model = {id:m.id, metadataSource:m.metadataSource || result.metadataSource, supportedProtocols:Array.isArray(m.protocols) ? m.protocols.filter(p => p === protocol) : [protocol]};
        for (const k of ['name','contextWindow','maxInputTokens','maxOutputTokens','input','reasoningEfforts','availableReasoningEfforts']) if (m[k] != null) model[k] = m[k];
        draft.models.set(m.id,model);
      }
      panel.innerHTML = [...draft.models.values()].map(m => '<label class="checkbox-row"><input type="checkbox" data-pool-model value="' + esc(m.id) + '" checked> ' + esc(m.id) + ' · ' + PROTOCOL_LABEL[protocol] + ' · 上下文 ' + esc(m.contextWindow ?? '未声明') + '</label>').join('') || '未返回模型，可手动填写模型 ID。';
      sync();
    } catch (e) { if (drafts.get(row) === draft) panel.textContent = '获取失败：' + e.message + '。可重试或手动填写。'; }
    finally { if (drafts.get(row) === draft) button.disabled = false; }
  }
  pool.addEventListener('click', e => {
    const row = e.target.closest('[data-pool-row]');
    if (row && e.target.closest('[data-pool-discover]')) { const task = discover(row); pending.add(task); task.finally(() => pending.delete(task)); }
    if (e.target.closest('[data-remove-upstream]')) sync();
  });
  pool.addEventListener('change', e => { const row = e.target.closest('[data-pool-row]'); if (row && e.target.dataset.field) invalidate(row); });
  pool.addEventListener('input', e => { const row = e.target.closest('[data-pool-row]'); if (row && e.target.dataset.field) invalidate(row); });
  pool.addEventListener('change', e => { if (e.target.matches('[data-pool-model]')) sync(); });
  type.addEventListener('change', () => { if (type.value !== 'merged') { for (const d of drafts.values()) d.controller.abort(); drafts.clear();
      for (const panel of pool.querySelectorAll('[data-pool-catalog]')) panel.innerHTML = '';
      for (const button of pool.querySelectorAll('[data-pool-discover]')) button.disabled = false;
    } });
  form.preparePoolDiscovery = async () => { await Promise.all([...pending]); sync(); };
}
