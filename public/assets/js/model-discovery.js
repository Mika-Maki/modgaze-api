import { api, esc, PROTOCOLS, PROTOCOL_LABEL } from './core.js';
import { renderReasoningEditor, mountReasoningEditor } from './reasoning.js';

const idsFrom = text => [...new Set(String(text || '').split(/\r?\n/).map(id => id.trim()).filter(Boolean))];
const metadataFields = ['name', 'contextWindow', 'maxInputTokens', 'maxOutputTokens', 'input', 'reasoningEfforts', 'availableReasoningEfforts', 'metadataSource'];

function importedModel(model, source) {
  const result = { id: model.id, metadataSource: source };
  for (const field of metadataFields) {
    if (model[field] !== undefined && model[field] !== null) result[field] = model[field];
  }
  if (Array.isArray(model.protocols)) {
    result.supportedProtocols = model.protocols.filter(protocol => PROTOCOLS.includes(protocol));
  }
  return result;
}

function modelSummary(model) {
  const efforts = model.availableReasoningEfforts ?? (Array.isArray(model.reasoningEfforts) ? model.reasoningEfforts : Object.keys(model.reasoningEfforts || {}));
  const labels = { none: '关闭', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' };
  return Array.isArray(efforts) && efforts.length ? efforts.map(effort => labels[effort] ? labels[effort] + ' (' + effort + ')' : String(effort)).join('、') : '未声明';
}

// Discovery belongs to this modal only. Changing credentials invalidates imported
// metadata immediately; late responses must never repopulate another draft.
export function mountGroupDiscovery(form) {
  const field = name => form.querySelector('[name="' + name + '"]');
  const area = field('models');
  const automatic = field('autoDiscover');
  const status = form.querySelector('[data-discovery-status]');
  const preview = form.querySelector('[data-discovery-preview]');
  const refresh = form.querySelector('[data-discovery-refresh]');
  const protocolInputs = [...form.querySelectorAll('[name="protocols"]')];
  const state = { sequence: 0, revision: 0, timer: null, pending: null, fingerprint: null, models: [], autoIds: null, disposed: false, protocolsEdited: false };
  form.discoveredModels = new Map();

  const source = () => ({
    baseURL: field('baseURL').value.trim(),
    upstreamApiKey: field('upstreamApiKey').value.trim(),
    protocols: protocolInputs.filter(input => input.checked).map(input => input.value),
  });
  const origin = () => { try { return new URL(field('baseURL').value).origin; } catch { return null; } };
  let keyOrigin = field('upstreamApiKey').value ? origin() : null;
  function checkOrigin() {
    if (keyOrigin && field('upstreamApiKey').value && keyOrigin !== origin()) {
      field('upstreamApiKey').value = '';
      keyOrigin = null;
      invalidate();
      setStatus('上游来源已变化。请重新输入该来源的 API Key。');
      return false;
    }
    if (field('upstreamApiKey').value && !keyOrigin) keyOrigin = origin();
    return true;
  }
  const fingerprint = value => JSON.stringify(value);
  const setStatus = message => { status.textContent = message; };
  function setBusy(busy) {
    refresh.disabled = busy;
    refresh.classList.toggle('loading', busy);
    preview.setAttribute('aria-busy', String(busy));
  }
  function renderPreview() {
    if (!state.models.length) { preview.innerHTML = ''; return; }
    const selected = new Set(idsFrom(area.value));
    const shown = state.models.slice(0, 100);
    preview.innerHTML = '<div class="flex items-center justify-between gap-2"><span class="field-hint">已选 ' + state.models.filter(model => selected.has(model.id)).length + ' / ' + state.models.length + ' 个上游模型</span><div class="chip-row"><button class="btn btn-sm btn-ghost" type="button" data-discovery-select="all">全选</button><button class="btn btn-sm btn-ghost" type="button" data-discovery-select="none">取消选择</button></div></div>' +
      '<div class="table-wrap" style="max-height:280px;overflow:auto"><table><thead><tr><th>导入</th><th>模型</th><th>上下文</th><th>最大输入</th><th>最大输出</th><th>思考等级</th><th>上游声明协议</th></tr></thead><tbody>' + shown.map(model => {
        const protocols = Array.isArray(model.protocols) ? model.protocols.map(protocol => PROTOCOL_LABEL[protocol] || protocol).join('、') || '无兼容协议' : '未声明';
        return '<tr><td><input type="checkbox" data-discovery-id="' + esc(model.id) + '" aria-label="导入 ' + esc(model.id) + '" ' + (selected.has(model.id) ? 'checked' : '') + '></td><td><code>' + esc(model.id) + '</code>' + (model.name ? '<div class="field-hint">' + esc(model.name) + '</div>' : '') + '</td><td>' + esc(model.contextWindow ?? '未声明') + '</td><td>' + esc(model.maxInputTokens ?? '未声明') + '</td><td>' + esc(model.maxOutputTokens ?? '未声明') + '</td><td>' + esc(modelSummary(model)) + '</td><td>' + esc(protocols) + '</td></tr>';
      }).join('') + '</tbody></table></div>' + (state.models.length > shown.length ? '<span class="field-hint">仅预览前 100 个模型；完整选择可在模型 ID 列表中调整。</span>' : '');
  }
  function invalidate() {
    state.sequence++;
    state.revision++;
    clearTimeout(state.timer);
    state.pending?.controller.abort();
    state.pending = null;
    state.fingerprint = null;
    state.models = [];
    form.discoveredModels.clear();
    if (state.autoIds !== null && area.value === state.autoIds) area.value = '';
    state.autoIds = null;
    setBusy(false);
    renderPreview();
  }
  async function discover(force = false) {
    clearTimeout(state.timer);
    if (state.disposed || !checkOrigin()) return;
    const body = source();
    const requested = fingerprint(body);
    if (state.pending?.fingerprint === requested) return state.pending.promise;
    if (!force && state.fingerprint === requested) return;
    if (!body.baseURL || !body.upstreamApiKey || !body.protocols.length) {
      setStatus('填写上游地址、API Key 并选择协议后即可获取模型。');
      return;
    }
    state.pending?.controller.abort();
    const controller = new AbortController();
    const sequence = ++state.sequence;
    const current = () => !state.disposed && sequence === state.sequence && fingerprint(source()) === requested;
    setBusy(true);
    setStatus('正在从上游获取模型信息…');
    const promise = (async () => {
      try {
        const result = await api('/api/groups/discover', { method: 'POST', body, signal: controller.signal });
        if (!current()) return;
        state.models = (result.models || []).filter(model => typeof model.id === 'string' && model.id);
        form.discoveredModels = new Map(state.models.map(model => [model.id, importedModel(model, result.metadataSource || (body.protocols[0] === 'google' ? 'upstream /v1beta/models' : 'upstream /v1/models'))]));
        if (!area.value.trim() || area.value === state.autoIds) {
          area.value = state.models.map(model => model.id).join('\n');
          state.autoIds = area.value;
        }
        // A model-list response only establishes protocols explicitly declared
        // by the upstream. Otherwise retain the user's routing choice.
        const protocols = (result.protocols || []).filter(protocol => PROTOCOLS.includes(protocol));
        if (protocols.length && !state.protocolsEdited) {
          if (state.models.some(model => !Array.isArray(model.protocols))) {
            for (const protocol of body.protocols) if (!protocols.includes(protocol)) protocols.push(protocol);
          }
          for (const input of protocolInputs) input.checked = protocols.includes(input.value);
        }
        state.fingerprint = fingerprint(source());
        renderPreview();
        setStatus((state.models.length ? '已获取 ' + state.models.length + ' 个模型，所选模型的能力信息会随分组保存。未声明的能力可稍后补充。' : '上游未返回可用模型，可手动填写模型 ID。') + ((result.warnings || []).length ? ' ' + result.warnings.join(' ') : ''));
      } catch (error) {
        if (current()) setStatus('获取失败：' + (error.message || '上游连接失败') + '。可重试或手动填写模型 ID。');
      } finally {
        if (!state.disposed && sequence === state.sequence) {
          state.pending = null;
          setBusy(false);
        }
      }
    })();
    state.pending = { fingerprint: requested, promise, controller };
    return promise;
  }
  function schedule() {
    clearTimeout(state.timer);
    if (!automatic.checked || state.disposed) return;
    const body = source();
    if (!body.baseURL || !body.upstreamApiKey) return;
    try { if (!['http:', 'https:'].includes(new URL(body.baseURL).protocol)) return; } catch { return; }
    state.timer = setTimeout(() => { void discover(); }, 700);
  }
  function onInput(event) {
    if (['baseURL', 'upstreamApiKey'].includes(event.target.name)) {
      if (event.target.name === 'upstreamApiKey') keyOrigin = field('upstreamApiKey').value ? origin() : null;
      if (!checkOrigin()) return;
      invalidate();
      setStatus(automatic.checked ? '填写完成后自动获取模型信息。' : '可点击“获取模型”或手动填写模型 ID。');
      schedule();
    } else if (event.target === area) renderPreview();
  }
  function onChange(event) {
    const target = event.target;
    if (['baseURL', 'upstreamApiKey'].includes(target.name)) {
      const current = fingerprint(source());
      if (state.fingerprint !== current && state.pending?.fingerprint !== current) onInput(event);
      return;
    }
    if (target.name === 'protocols') {
      state.revision++;
      state.protocolsEdited = true;
      if (state.fingerprint) state.fingerprint = fingerprint(source());
      else { invalidate(); schedule(); }
    }
    else if (target === automatic) {
      clearTimeout(state.timer);
      if (automatic.checked) schedule();
      else {
        state.revision++;
        state.sequence++;
        state.pending?.controller.abort();
        state.pending = null;
        setBusy(false);
        setStatus('已关闭自动获取，可手动填写模型或点击获取。');
      }
    } else if (target.dataset.discoveryId) {
      const selected = new Set(idsFrom(area.value));
      if (target.checked) selected.add(target.dataset.discoveryId);
      else selected.delete(target.dataset.discoveryId);
      area.value = [...selected].join('\n');
      state.autoIds = null;
      renderPreview();
    }
  }
  function onClick(event) {
    if (event.target.closest('[data-discovery-refresh]')) {
      event.preventDefault();
      void discover(true);
    } else {
      const button = event.target.closest('[data-discovery-select]');
      if (!button) return;
      const selected = new Set(idsFrom(area.value));
      for (const model of state.models) {
        if (button.dataset.discoverySelect === 'all') selected.add(model.id);
        else selected.delete(model.id);
      }
      area.value = [...selected].join('\n');
      state.autoIds = null;
      renderPreview();
    }
  }
  form.prepareModelDiscovery = async () => {
    if (!checkOrigin() || !field('upstreamApiKey').value.trim()) throw new Error('请重新输入该来源的上游 API Key');
    if (state.fingerprint && state.fingerprint !== fingerprint(source())) invalidate();
    const revision = state.revision;
    const before = source();
    if (automatic.checked) await discover();
    else if (state.pending) await state.pending.promise;
    if (state.disposed) throw new Error('已取消创建分组');
    const after = source();
    if (revision !== state.revision || before.baseURL !== after.baseURL || before.upstreamApiKey !== after.upstreamApiKey) {
      throw new Error('上游信息已变化，请等待模型获取完成后再创建分组');
    }
  };
  form.addEventListener('input', onInput);
  form.addEventListener('change', onChange);
  form.addEventListener('click', onClick);
  schedule();
  return () => {
    state.disposed = true;
    state.pending?.controller.abort();
    clearTimeout(state.timer);
    state.sequence++;
    form.discoveredModels.clear();
    form.removeEventListener('input', onInput);
    form.removeEventListener('change', onChange);
    form.removeEventListener('click', onClick);
  };
}

// The server resolves the saved route and credential. The browser sends neither.
export function renderModelCatalog(group, model) {
  const protocols = PROTOCOLS.filter(protocol => group.routes?.[protocol]);
  const declared = Array.isArray(model?.supportedProtocols);
  return '<section class="field span-2"><label>按上游探测选择模型协议</label>' +
    (protocols.length ? '<div class="chip-row"><select name="catalogProtocol" class="select" aria-label="用于获取目录的分组路由">' +
      protocols.map(p => '<option value="' + p + '">' + PROTOCOL_LABEL[p] + '</option>').join('') +
      '</select><button type="button" class="btn btn-sm" data-catalog-fetch>获取上游模型列表</button></div>' +
      (model ? '' : '<label>选择模型并带入能力<select class="select" name="catalogModel" disabled><option value="">请先获取列表</option></select></label>') +
      '<button class="btn btn-sm" type="button" data-catalog-apply disabled>应用当前模型的上游声明协议</button>' : '<span class="field-hint">没有已配置的分组路由，请手动填写模型。</span>') +
    '<span class="field-hint" role="status" aria-live="polite" data-catalog-status></span></section>' +
    '<fieldset class="field span-2"><legend>模型可用协议</legend><label class="checkbox-row"><input type="checkbox" name="inheritProtocols" ' + (!declared ? 'checked' : '') + '> 继承可用路由（清除模型声明）</label><div class="chip-row">' +
    PROTOCOLS.map(p => '<label class="checkbox-row"><input type="checkbox" name="supportedProtocols" value="' + p + '" ' + (declared && model.supportedProtocols.includes(p) ? 'checked' : '') + '> ' + PROTOCOL_LABEL[p] + '</label>').join('') +
    '</div><span class="field-hint">手动勾选会退出继承；不继承且没有勾选时，不允许任何协议。</span></fieldset>' +
    '<fieldset class="field span-2"><legend>主动实测协议（可能收费）</legend><span class="field-hint">只向已配置的路由发送真实请求。Images 每次生成 1 张图。成功结果会加入模型协议，未知结果不会删除已有选择。</span><div class="chip-row">' +
    PROTOCOLS.map(p => '<label class="checkbox-row"><input type="checkbox" name="probeProtocol" value="' + p + '" ' + (model?.routes?.[p] || group.routes?.[p] ? '' : 'disabled') + '> ' + PROTOCOL_LABEL[p] + '</label>').join('') +
    '</div><button type="button" class="btn btn-sm" data-probe-run>实测所选协议…</button><span role="status" aria-live="polite" class="field-hint" data-probe-status></span></fieldset>';
}

export function mountModelCatalog(form) {
  const field = name => form.querySelector('[name="' + name + '"]');
  const route = field('catalogProtocol'), picker = field('catalogModel');
  const inherit = field('inheritProtocols'), checks = [...form.querySelectorAll('[name="supportedProtocols"]')];
  const fetchButton = form.querySelector('[data-catalog-fetch]'), apply = form.querySelector('[data-catalog-apply]');
  const status = form.querySelector('[data-catalog-status]');
  let catalog = new Map(), request, probe;
  const probeChecks = [...form.querySelectorAll('[name="probeProtocol"]')];
  const probeButton = form.querySelector('[data-probe-run]'), probeStatus = form.querySelector('[data-probe-status]');
  function cancelProbe() {
    probe?.abort(); probe = null;
    if (probeButton) probeButton.disabled = false;
    if (probeStatus) probeStatus.textContent = '';
  }
  async function runProbe() {
    const model = field('id').value.trim(), upstreamModel = field('upstreamModel').value.trim();
    const protocols = probeChecks.filter(c => c.checked && !c.disabled).map(c => c.value);
    if (!model || !protocols.length) { probeStatus.textContent = '请填写模型 ID 并选择至少一个已配置的协议。'; return; }
    const names = protocols.map(p => PROTOCOL_LABEL[p]).join('、');
    if (!window.confirm('对 ' + (upstreamModel || model) + ' 的 ' + names + ' 发送真实上游请求？可能产生费用。' + (protocols.includes('images') ? 'Images 将生成 1 张图。' : ''))) return;
    cancelProbe(); const controller = probe = new AbortController();
    probeButton.disabled = true; probeStatus.textContent = '正在实测…';
    try {
      const response = await api('/api/groups/' + encodeURIComponent(form.dataset.group) + '/probe-protocols', { method: 'POST', body: { model, ...(upstreamModel ? {upstreamModel} : {}), protocols }, signal: controller.signal });
      if (probe !== controller || field('id').value.trim() !== model || field('upstreamModel').value.trim() !== upstreamModel) return;
      const positive = protocols.filter(p => response.protocols.includes(p));
      if (positive.length) {
        inherit.checked = false;
        for (const c of checks) if (positive.includes(c.value)) c.checked = true;
      }
      probeStatus.textContent = response.results.map(r => (PROTOCOL_LABEL[r.protocol] || r.protocol) + '：' + (r.state === 'supported' ? '支持' : '未知（原选择未更改）') + (r.message ? ' · ' + r.message : '')).join('；');
    } catch (error) { if (probe === controller) probeStatus.textContent = '实测失败，未更改选择：' + error.message; }
    finally { if (probe === controller) { probe = null; probeButton.disabled = false; } }
  }
  const current = () => catalog.get(field('upstreamModel').value.trim() || field('id').value.trim());
  function reset() {
    request?.abort(); request = null; catalog.clear();
    if (picker) { picker.innerHTML = '<option value="">请选择上游模型</option>'; picker.disabled = true; }
    if (apply) apply.disabled = true;
    if (fetchButton) fetchButton.disabled = false;
    status.textContent = '';
  }
  function describe() {
    const m = current();
    if (apply) apply.disabled = !Array.isArray(m?.protocols);
    if (!m) { status.textContent = '请选择目录中的模型或手动填写；当前协议选择未更改。'; return; }
    status.textContent = Array.isArray(m.protocols) ? '上游声明协议：' + (m.protocols.map(p => PROTOCOL_LABEL[p] || p).join('、') || '无兼容协议') : '上游未声明该模型的协议，保留当前选择。';
  }
  function useDeclared(m) {
    if (!Array.isArray(m?.protocols)) return;
    inherit.checked = false;
    for (const check of checks) check.checked = m.protocols.includes(check.value);
  }
  async function fetchCatalog() {
    reset(); const controller = request = new AbortController();
    fetchButton.disabled = true; status.textContent = '正在获取上游目录…';
    try {
      const result = await api('/api/groups/' + encodeURIComponent(form.dataset.group) + '/discover', { method: 'POST', body: { protocol: route.value }, signal: controller.signal });
      if (request !== controller) return;
      catalog = new Map(result.models.map(m => [m.id, m]));
      if (picker) {
        picker.innerHTML = '<option value="">请选择上游模型</option>' + [...catalog.values()].map(m => '<option value="' + esc(m.id) + '">' + esc(m.id) + '</option>').join('');
        picker.disabled = !catalog.size;
      }
      describe(); status.textContent = '已获取 ' + catalog.size + ' 个模型。' + status.textContent + (result.warnings || []).join(' ');
    } catch (error) { if (request === controller) status.textContent = '获取失败：' + error.message + '。仍可手动填写。'; }
    finally { if (request === controller) { request = null; fetchButton.disabled = false; } }
  }
  function change(event) {
    const target = event.target;
    if ([route, picker, inherit, ...checks, ...probeChecks].includes(target)) cancelProbe();
    if (target === route) { reset(); return; }
    if (checks.includes(target)) { inherit.checked = false; return; }
    if (target === inherit && inherit.checked) { for (const check of checks) check.checked = false; return; }
    if (target !== picker || !picker) return;
    const m = catalog.get(picker.value); if (!m) return;
    for (const name of ['id', 'name', 'contextWindow', 'maxInputTokens', 'maxOutputTokens']) field(name).value = m[name] ?? '';
    field('upstreamModel').value = ''; field('input').value = (m.input || []).join(', ');
    form.dataset.catalogSource = m.metadataSource || (route.value === 'google' ? 'upstream /v1beta/models' : 'upstream /v1/models');
    form.querySelector('[data-model-reasoning]').innerHTML = renderReasoningEditor({ ...m, reasoningPreset: null });
    mountReasoningEditor(form); useDeclared(m); describe();
  }
  const input = event => { if (['id','upstreamModel'].includes(event.target.name)) { cancelProbe(); if (catalog.size) describe(); } };
  function click(event) {
    if (probeButton && event.target.closest('[data-probe-run]') === probeButton) void runProbe();
    if (fetchButton && event.target.closest('[data-catalog-fetch]') === fetchButton) void fetchCatalog();
    if (apply && event.target.closest('[data-catalog-apply]') === apply) { useDeclared(current()); describe(); }
  }
  form.addEventListener('change', change); form.addEventListener('input', input); form.addEventListener('click', click);
  return () => { cancelProbe(); reset(); form.removeEventListener('change', change); form.removeEventListener('input', input); form.removeEventListener('click', click); };
}
