import { zstdRequestFields, canCreateVirtualKey, directKeyHint, billingCards, billingAmount, validBilling, tokenUsageCards, groupRateLimitFields, $, $$, icon, esc, PROTOCOLS, PROTOCOL_LABEL, PROTOCOL_AUTH, PROTOCOL_PATH, AUDIT_LABELS, app, nf, fmtNum, fmtMs, fmtBytes, fmtPercent, fmtDuration, fmtTime, timeAgo, statusClass, protoBadge, protoBadges, groupAccent, routerBase, routerV1, findGroup, findKey, groupRequestStats, summary, settings, runtime, api, applyTheme, toggleTheme, updateChrome, setUnauthorizedHandler, emptyState, toast, dismissToast, openModal, closeModal, confirmModal, showTestResult, setTestLoading, copyToClipboard, copyEndpoint, downloadText, applyKeyReveals } from "./core.js";
import { mountBulkCatalog, mountGroupDiscovery, renderModelCatalog, renderModelProtocolFields, mountModelCatalog } from './model-discovery.js';
import { renderReasoningEditor, mountReasoningEditor } from './reasoning.js';
/* ---------------- command palette ---------------- */
function openCommandPalette() {
  const commands = [
    { id: 'overview', label: '打开概览', icon: 'overview', hint: 'G O' },
    { id: 'groups', label: '打开上游分组', icon: 'groups', hint: 'G G' },
    { id: 'keys', label: '打开本地密钥', icon: 'key', hint: 'G K' },
    { id: 'logs', label: '打开日志', icon: 'clock' },
    { id: 'system', label: '打开系统与维护', icon: 'settings', hint: 'G S' },
    { id: 'new-group', label: '新建上游分组', icon: 'plus' },
    { id: 'create-backup', label: '立即创建配置备份', icon: 'archive' },
    { id: 'reload', label: '重新加载配置文件', icon: 'refresh' },
    { id: 'copy-endpoint', label: '复制本地 Base URL', icon: 'copy' },
    { id: 'refresh', label: '刷新当前数据', icon: 'refresh' },
    { id: 'logout', label: '退出登录', icon: 'logout' },
  ];
  for (const group of app.data?.groups || []) commands.push({ id: 'group:' + group.id, label: '打开分组 · ' + group.name, icon: 'groups', hint: group.id });
  app.commandItems = commands;
  app.commandIndex = 0;
  openModal({
    title: '', bare: true, body: '<div class="command-input-wrap">' + icon('search') + '<input class="command-input" id="command-input" placeholder="搜索动作或分组…" autocomplete="off" autofocus></div><div class="command-section">动作</div><div class="command-list" id="command-list"></div>',
    size: 'command-modal', showIcon: false, onMount: function () {
      renderCommandList('');
      $('#command-input').addEventListener('input', function (event) { renderCommandList(event.target.value); });
      $('#command-input').addEventListener('keydown', function (event) {
        const items = $$('#command-list .command-item');
        if (!items.length) return;
        if (event.key === 'ArrowDown') { event.preventDefault(); app.commandIndex = Math.min(items.length - 1, app.commandIndex + 1); focusCommand(items); }
        else if (event.key === 'ArrowUp') { event.preventDefault(); app.commandIndex = Math.max(0, app.commandIndex - 1); focusCommand(items); }
        else if (event.key === 'Enter') { event.preventDefault(); items[app.commandIndex % items.length]?.click(); }
      });
    },
    onClose: function () { app.commandItems = []; },
  });
}
function renderCommandList(query) {
  const list = $('#command-list');
  if (!list) return;
  const normalized = String(query || '').trim().toLowerCase();
  const matches = app.commandItems.filter(function (command) { return !normalized || command.label.toLowerCase().includes(normalized) || command.id.toLowerCase().includes(normalized); });
  app.commandIndex = 0;
  if (!matches.length) { list.innerHTML = '<div class="command-empty">没有匹配的动作</div>'; return; }
  list.innerHTML = matches.map(function (command, index) {
    return '<button class="command-item ' + (index === 0 ? 'focus' : '') + '" data-action="command-run" data-command="' + esc(command.id) + '">' + icon(command.icon) + '<span class="cmd-label">' + esc(command.label) + '</span>' + (command.hint ? '<kbd>' + esc(command.hint) + '</kbd>' : '') + '</button>';
  }).join('');
}
function focusCommand(items) {
  items.forEach(function (item, index) { item.classList.toggle('focus', index === app.commandIndex); });
  items[app.commandIndex]?.scrollIntoView({ block: 'nearest' });
}
/* ---------------- modal forms ---------------- */
function nextGroupId() {
  const used = new Set((app.data?.groups || []).map(function (group) { return group.id; }));
  let index = 1;
  while (used.has('group-' + String(index).padStart(3, '0'))) index += 1;
  return 'group-' + String(index).padStart(3, '0');
}
function keyExpiryField(key = {}) {
  const date = key.expiresAt ? new Date(key.expiresAt) : null;
  const pad = number => String(number).padStart(2, '0');
  const localValue = date && !Number.isNaN(date.getTime())
    ? String(date.getFullYear()).padStart(4, '0') + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
    : '';
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return '<div class="field"><label for="key-expires-at">MR Expires at</label><input class="input" id="key-expires-at" type="datetime-local" name="expiresAt" step="1" value="' + esc(localValue) + '" data-original-local="' + esc(localValue) + '" data-original-expires-at="' + esc(key.expiresAt || '') + '"><span class="field-hint">留空表示永不过期，到期后自动删除此 MR Key。浏览器本地时区：' + esc(timezone) + '；保存时转换为 UTC。</span></div>';
}
function keyTokenLimitFields(limits = {}) {
  const labels = { totalTokens: 'Total Token 总额度', inputTokens: 'In Token 输入额度', outputTokens: 'Out Token 输出额度', cachedTokens: 'Cached Token 缓存额度', dayTokens: 'Day Token 每日额度' };
  return '<fieldset class="form-grid" style="border:0;padding:0;margin:0"><legend class="field-hint" style="padding:0 0 10px">MR Key Token 限额 · 留空或 0 表示不限；每日按服务器本地时区重置。Cached 已含在 In 中。</legend>' + Object.entries(labels).map(([name, label]) => '<div class="field"><label for="key-limit-' + name + '">' + label + '</label><input class="input" id="key-limit-' + name + '" name="tokenLimit_' + name + '" type="number" min="0" max="9007199254740991" step="1" value="' + esc(limits[name] || '') + '" placeholder="不限"></div>').join('') + '</fieldset>';
}
function keyBillingLimitFields(limits = {}) {
  const fields = ['USD', 'CNY'].map(currency => '<div class="field"><label for="key-billing-' + currency + '">' + currency + ' 累计金额上限</label><input class="input" type="number" min="0" max="9007199.254740" step="0.000001" id="key-billing-' + currency + '" name="billingLimit_' + currency + '" value="' + esc(limits?.[currency] || '') + '" placeholder="不限"></div>').join('');
  return '<fieldset class="form-grid"><legend>MR Key 金额上限（可选）</legend>' + fields + '<span class="field-hint">两种币种分别累计，不换汇。留空或 0 表示该币种不限。按已结算的上游用量检查后续请求；已在途请求仍可完成。这不是上游账单的费用保证。</span></fieldset>';
}
function modelPricingFields(pricing) {
  const inputs = [['inputPerMillion', '输入单价', '必填'], ['outputPerMillion', '输出单价', '必填'], ['cachedInputPerMillion', '缓存输入单价', '默认使用输入单价'], ['multiplier', '计费倍率', '默认 1']];
  return '<fieldset class="form-grid two span-2"><legend>模型计价（可选）</legend><div class="field span-2"><label for="model-currency">结算币种</label><select class="select" id="model-currency" name="pricingCurrency">' + ['USD', 'CNY'].map(currency => '<option value="' + currency + '"' + (pricing?.currency === currency ? ' selected' : '') + '>' + currency + '</option>').join('') + '</select><span class="field-hint">单价按每百万 Token 填写。输入和输出单价均填 0 表示免费；清空所有单价和倍率则不计价。修改不影响历史结算。</span></div>' + inputs.map(([field, label, hint]) => '<div class="field"><label for="model-price-' + field + '">' + label + '</label><input class="input" type="number" min="0" max="1000000" step="0.000001" id="model-price-' + field + '" name="pricing_' + field + '" value="' + esc(pricing?.[field] ?? '') + '" placeholder="' + hint + '"></div>').join('') + '</fieldset>';
}
function openCreateGroupModal() {
  const id = nextGroupId();
  let disposeDiscovery;
  const protocols = PROTOCOLS.map(function (protocol) { return '<label class="checkbox-row"><input type="checkbox" name="protocols" value="' + protocol + '" ' + (protocol === 'chat' ? 'checked' : '') + '> ' + PROTOCOL_LABEL[protocol] + ' <span class="faint">' + PROTOCOL_PATH[protocol] + '</span></label>'; }).join('');
  openModal({
    title: '新建上游分组', subtitle: '一个分组 = 一套上游凭证 + 路由 + 模型目录。保存后立即生效。', size: 'wide', icon: 'plus',
    body: '<form class="form-grid two" data-form="create-group" id="create-group-form">' +
      '<label class="field span-2">分组类型<select class="select" name="type"><option value="standard">普通分组</option><option value="merged">MergedGroup · 共享上游池</option></select></label><template data-new-pool></template>' +
      '<div class="field"><label>分组 ID <span class="req">*</span></label><input class="input" name="id" value="' + esc(id) + '" required pattern="[A-Za-z0-9][A-Za-z0-9._\\-]{0,63}"><span class="field-hint">字母、数字、点、下划线、短横线；作为内部标识。</span></div>' +
      '<div class="field"><label>展示名称</label><input class="input" name="name" placeholder="例如：OpenAI 官方、Kimi 高速通道"></div>' +
      '<div class="field span-2"><label>上游 Base URL <span class="req">*</span></label><input class="input" name="baseURL" placeholder="https://api.example.com/v1" required><span class="field-hint">API 前缀，不要填写 /chat/completions 或 /messages 完整路径。</span></div>' +
      '<div class="field span-2"><label>协议</label><div class="chip-row" style="gap:12px">' + protocols + '</div><span class="field-hint">选中的协议会共用同一个 Base URL；保存后可分别修改成不同上游。</span></div>' +
      '<div class="field span-2"><label>上游 API Key <span class="req">*</span></label><input class="input" name="upstreamApiKey" type="password" autocomplete="off" placeholder="sk-..." required><span class="field-hint">只保存在 0600 配置文件中；界面之后只显示尾号。</span></div>' +
      '<div class="field span-2"><div class="flex items-center justify-between gap-2"><label class="checkbox-row"><input type="checkbox" name="autoDiscover" checked> 自动获取上游模型信息</label><button class="btn btn-sm" type="button" data-discovery-refresh>' + icon('refresh') + ' 获取模型</button></div><span class="field-hint" data-discovery-status role="status" aria-live="polite">填写上游地址和 API Key 后自动获取模型、上下文、思考等级与声明协议。</span></div>' +
      '<div class="field span-2" data-discovery-preview></div>' +
      '<div class="field span-2"><label>模型 ID 列表 <span class="req">*</span></label><textarea class="textarea" name="models" placeholder="自动获取，或手动填写 model-a&#10;model-b&#10;model-c"></textarea><span class="field-hint">每行一个；模型 ID 中的逗号会原样保留。删除不需要的 ID 即可取消导入；保留的模型会带入上游已声明的能力。</span></div>' +
      zstdRequestFields() +
      '<details class="field span-2"><summary>高级配置：能力覆盖、限流与虚拟 Key</summary><div class="form-grid two">' +
      '<div class="field"><label>统一上下文窗口（可选）</label><input class="input" name="contextWindow" type="number" min="1" placeholder="留空 = 使用各模型的上游声明"></div>' +
      '<div class="field"><label>统一最大输出 tokens（可选）</label><input class="input" name="maxOutputTokens" type="number" min="1" placeholder="留空 = 使用各模型的上游声明"></div>' +
      '<div class="field span-2"><label>分组限流</label><span class="field-hint">默认 0 = 无上限；同组所有 Key 共享预算，RPM 按每 60 秒计数，并发包含 SSE 全生命周期。保存后热生效。</span></div>' +
      groupRateLimitFields({}, 'create-group-limits') +
      '<div class="field span-2"><label>虚拟 Key 标签</label><input class="input" name="label" placeholder="默认密钥（留空使用默认标签）"><span class="field-hint">会自动生成一个 mr- 开头的虚拟 Key，保存后立即显示。</span></div>' +
      '<div class="span-2">' + keyExpiryField() + '</div>' +
      '<div class="span-2">' + keyTokenLimitFields() + keyBillingLimitFields() + '</div>' +
      '</div></details>' +
      '<div class="form-error span-2" role="alert"></div>' +
      '<div class="form-actions span-2"><button class="btn btn-ghost" type="button" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit">' + icon('check') + ' 创建分组</button></div></form>',
    onMount: modal => { const form = modal.querySelector('[data-form="create-group"]'); disposeDiscovery = mountGroupDiscovery(form); form.querySelector('[data-new-pool]').insertAdjacentHTML('afterend', poolEditor()); mountPool(form); },
    onClose: () => { disposeDiscovery?.(); },
  });
}

function openEditGroupModal(group) {
  openModal({
    title: '编辑分组', subtitle: '保存后立即生效。重命名会保留已有 Key。', icon: 'edit',
    body: '<form class="form-grid" data-form="group-basic" data-group-type="' + esc(group.type || 'standard') + '" data-group="' + esc(group.id) + '">' +
      '<div class="field"><label>展示名称</label><input class="input" name="name" value="' + esc(group.name) + '" maxlength="80"></div>' +
      '<div class="field"><label>分组 ID</label><input class="input" name="newId" value="' + esc(group.id) + '" pattern="[A-Za-z0-9][A-Za-z0-9._\\-]{0,63}"><span class="field-hint">修改后 URL 与配置中的 ID 会同步变化。</span></div>' +
      zstdRequestFields(group.zstdRequest) +
      (group.type === 'merged' ? poolEditor(group.upstreams) : '') +
      '<div class="field"><label>分组限流</label><span class="field-hint">0 = 无上限；同组所有 Key 共享预算。RPM 按每 60 秒计数，并发包含 SSE 全生命周期。</span></div>' +
      groupRateLimitFields(group.rateLimits || {}, 'edit-group-limits') +
      '<label class="switch"><input type="checkbox" name="enabled" ' + (group.enabled ? 'checked' : '') + '><span class="track"></span><span>允许这个分组接受客户端请求</span></label>' +
      '<div class="form-error" role="alert"></div>' +
      '<div class="form-actions"><button class="btn btn-ghost" type="button" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit">' + icon('check') + ' 保存</button></div></form>',
    onMount: modal => { if (group.type === 'merged') mountPool(modal.querySelector('form')); },
  });
}

function openRouteModal(group, protocol, modelId) {
  const model = modelId ? group.models.find(function (item) { return item.id === modelId; }) : null;
  const route = modelId ? model?.routes?.[protocol] : group.routes?.[protocol];
  const defaultBase = route?.baseURL || group.routes?.[protocol]?.baseURL || '';
  const protocolOptions = PROTOCOLS.map(function (item) { return '<option value="' + item + '" ' + (item === protocol ? 'selected' : '') + '>' + PROTOCOL_LABEL[item] + '</option>'; }).join('');
  const authOptions = [...new Set(Object.values(PROTOCOL_AUTH))].map(function (value) { return '<option value="' + value + '" ' + ((route?.auth || PROTOCOL_AUTH[protocol]) === value ? 'selected' : '') + '>' + value + '</option>'; }).join('');
  const keyHint = route?.key ? '当前路由级 Key：' + route.key.masked + '（留空保留）' : '留空则使用分组级上游 Key';
  openModal({
    title: modelId ? '模型路由覆盖' : '分组协议路由', subtitle: modelId ? ('仅对模型 ' + modelId + ' 生效，优先于分组路由') : '为这个协议指定上游 Base URL 与鉴权方式', icon: 'link',
    body: '<form class="form-grid" data-form="route" data-group="' + esc(group.id) + '" data-protocol="' + esc(protocol) + '" data-model-id="' + esc(modelId || '') + '">' +
      '<div class="field"><label>协议</label><select class="select" name="protocol" disabled title="协议由打开此对话框的入口决定">' + protocolOptions + '</select></div>' +
      '<div class="field"><label>Base URL <span class="req">*</span></label><input class="input" name="baseURL" value="' + esc(defaultBase) + '" placeholder="https://api.example.com/v1" required><span class="field-hint">路由器会在这里追加 /v1/chat/completions 等原生端点。</span></div>' +
      '<div class="field"><label>鉴权方式</label><select class="select" name="auth">' + authOptions + '</select></div>' +
      '<div class="field"><label>路由级上游 Key（可选）</label><input class="input" name="upstreamApiKey" type="password" autocomplete="off" placeholder="' + esc(keyHint) + '"><span class="field-hint">用于同分组内不同协议使用不同 Key；留空保留现有值。</span></div>' +
      (route?.key ? '<label class="checkbox-row"><input type="checkbox" name="clearKey"> 清除这个路由级 Key，改用分组级 Key</label>' : '') +
      zstdRequestFields(route?.zstdRequest, { override: true }) +
      '<div class="form-error" role="alert"></div>' +
      '<div class="form-actions"><button class="btn btn-ghost" type="button" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit">' + icon('check') + ' 保存路由</button></div></form>',
  });
}

function openModelModal(group, model) {
  const isEdit = Boolean(model);
  let disposeCatalog;
  const routeBlocks = PROTOCOLS.map(function (protocol) {
    const route = model?.routes?.[protocol];
    const authOptions = [...new Set(Object.values(PROTOCOL_AUTH))].map(function (value) { return '<option value="' + value + '" ' + ((route?.auth || PROTOCOL_AUTH[protocol]) === value ? 'selected' : '') + '>' + value + '</option>'; }).join('');
    return '<div class="inline-toggle" style="align-items:flex-start;flex-direction:column"><div class="flex justify-between items-center w-full gap-2"><span class="proto proto-' + protocol + '">' + PROTOCOL_LABEL[protocol] + '</span>' + (route ? '<span class="badge badge-purple">已有覆盖</span>' : '<span class="badge">跟随分组</span>') + '</div><div class="form-grid two w-full" style="margin-top:9px"><div class="field span-2"><label>Base URL</label><input class="input" name="route_' + protocol + '_baseURL" value="' + esc(route?.baseURL || '') + '" placeholder="留空跟随分组路由"><span class="field-hint">' + (route?.key ? '现有路由 Key：' + esc(route.key.masked) + '，留空保留。' : '') + '</span></div><div class="field"><label>鉴权</label><select class="select" name="route_' + protocol + '_auth">' + authOptions + '</select></div><div class="field"><label>路由 Key（可选）</label><input class="input" name="route_' + protocol + '_key" type="password" autocomplete="off" placeholder="' + (route?.key ? '保留现有 Key' : '可选') + '"></div>' +
      zstdRequestFields(route?.zstdRequest, { override: true, prefix: 'route_' + protocol + '_' }) +
      '<label class="checkbox-row span-2"><input type="checkbox" name="route_' + protocol + '_clear"> 删除这个协议的路由覆盖</label></div></div>';
  }).join('');
  const inputValue = (model?.input || []).join(', ');
  const defaults = model?.defaults ? JSON.stringify(model.defaults, null, 2) : '';
  openModal({
    title: isEdit ? '编辑模型 · ' + model.id : '添加模型', subtitle: isEdit ? '只修改需要变化的字段；路由覆盖留空即跟随分组。' : '默认从已保存的 Provider 获取模型与能力，选择后即可保存。', size: 'wide', icon: 'database',
    body: '<form class="form-grid two" data-form="model" data-group="' + esc(group.id) + '" data-model-id="' + esc(model?.id || '') + '">' +
      (isEdit ? '' : renderModelCatalog(group, model)) +
      '<div class="field"><label>模型 ID <span class="req">*</span></label><input class="input" name="id" value="' + esc(model?.id || '') + '" required><span class="field-hint">客户端请求里的 model 字段。</span></div>' +
      '<div class="field"><label>展示名称</label><input class="input" name="name" value="' + esc(model?.name || '') + '" placeholder="可选"></div>' +
      (isEdit ? renderModelCatalog(group, model) : '') + renderModelProtocolFields(group, model) +
      '<details class="field span-2"><summary>高级配置：能力、提示词与路由</summary><div class="form-grid two">' +
      '<div class="field span-2"><label>上游模型名（可选）</label><input class="input" name="upstreamModel" value="' + esc(model?.upstreamModel || '') + '" placeholder="留空表示与模型 ID 相同"><span class="field-hint">用于客户端模型名与上游不一致的情况。</span></div>' +
      '<div class="field span-2"><label for="model-system-prompt">模型系统提示词（可选）</label><textarea class="textarea" id="model-system-prompt" name="systemPrompt" maxlength="65536" rows="4">\n' + esc(model?.systemPrompt ?? '') + '</textarea><span class="field-hint">留空时不添加模型提示词。</span></div>' +
      '<label class="checkbox-row span-2"><input type="checkbox" name="responseCompatibility"' + (model?.responseCompatibility ? ' checked' : '') + '> 启用响应兼容处理</label>' +
      '<div class="field span-2"><label for="model-fernet-env">Fernet 密钥环境变量名（可选）</label><input class="input" id="model-fernet-env" name="fernetKeyEnv" maxlength="128" pattern="[A-Za-z_][A-Za-z0-9_]*" value="' + esc(model?.fernetKeyEnv ?? '') + '" placeholder="例如 MODGAZE_FERNET_KEY" autocomplete="off" spellcheck="false"><span class="field-hint">只填写运行服务时设置的变量名，请勿粘贴密钥。</span></div>' +
      '<div class="field"><label>上下文窗口</label><input class="input" name="contextWindow" type="number" min="1" value="' + esc(model?.contextWindow ?? '') + '" placeholder="留空 = 未声明"></div>' +
      '<div class="field"><label>最大输入 tokens</label><input class="input" name="maxInputTokens" type="number" min="1" value="' + esc(model?.maxInputTokens ?? '') + '" placeholder="留空 = 未声明"></div>' +
      '<div class="field"><label>最大输出 tokens</label><input class="input" name="maxOutputTokens" type="number" min="1" value="' + esc(model?.maxOutputTokens ?? '') + '" placeholder="留空 = 未声明"></div>' +
      '<div class="field span-2"><label>输入模态</label><input class="input" name="input" value="' + esc(inputValue) + '" placeholder="text, image, audio"><span class="field-hint">逗号分隔；仅作为 /v1/models 发现元数据，不做请求转换。</span></div>' +
      '<div class="span-2" data-model-reasoning>' + renderReasoningEditor(model) + '</div>' +
      modelPricingFields(model?.pricing) +
      '<details class="field span-2"><summary class="field-hint">高级设置：协议默认参数</summary><textarea class="textarea" name="defaults" aria-label="协议默认参数 JSON" placeholder=\'{"responses":{"reasoning":{"effort":"high"}}}\'>' + esc(defaults) + '</textarea></details>' +
      (group.type === 'merged' ? '<fieldset class="field span-2"><legend>模型绑定上游</legend>' + group.upstreams.map(u => '<label class="checkbox-row"><input type="checkbox" name="upstreamIds" value="' + esc(u.id) + '"' + (model?.upstreamIds?.includes(u.id) ? ' checked' : '') + '> ' + esc(u.name || u.id) + ' · ' + esc(u.baseURL) + '</label>').join('') + '<span class="field-hint">留空则使用共享池中所有匹配协议的上游。</span></fieldset>' : '<div class="field span-2"><div class="divider-labeled">模型级路由覆盖（可选）</div><div class="settings-stack">' + routeBlocks + '</div></div>') +
      '</div></details>' +
      '<div class="form-error span-2" role="alert"></div>' +
      '<div class="form-actions span-2"><button class="btn btn-ghost" type="button" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit">' + icon('check') + ' ' + (isEdit ? '保存模型' : '添加模型') + '</button></div></form>',
    onMount: modal => { const form = modal.querySelector('[data-form="model"]'); mountReasoningEditor(form); disposeCatalog = mountModelCatalog(form, group); },
    onClose: () => { disposeCatalog?.(); },
  });
}

function openBulkModelsModal(group) {
  let dispose;
  openModal({
    title: '批量导入模型', subtitle: '从 Provider 选择模型与协议，自动导入能力；重复 ID 自动跳过。', size: 'wide', icon: 'upload',
    body: '<form class="form-grid" data-form="bulk-models" data-group="' + esc(group.id) + '">' +
      renderModelCatalog(group, {id:''}) + '<div data-bulk-catalog></div>' +
      '<details class="field"><summary>手动填写与统一能力覆盖</summary><div class="field"><label>模型 ID</label><textarea class="textarea import-area" name="models" style="min-height:200px" required placeholder="model-a&#10;model-b&#10;model-c"></textarea><span class="field-hint">也支持逗号分隔。目录模型会保留自动获取的能力。</span></div>' +
      '<div class="form-grid two"><div class="field"><label>统一上下文窗口（可选）</label><input class="input" name="contextWindow" type="number" min="1" placeholder="不设置"></div><div class="field"><label>统一最大输出（可选）</label><input class="input" name="maxOutputTokens" type="number" min="1" placeholder="不设置"></div></div>' +
      '</details>' +
      '<div class="form-error" role="alert"></div>' +
      '<div class="form-actions"><button class="btn btn-ghost" type="button" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit">' + icon('upload') + ' 导入模型</button></div></form>',
    onMount: modal => { dispose = mountBulkCatalog(modal.querySelector('form'), group); },
    onClose: () => dispose?.(),
  });
}

function groupSelectOptions(selected, groups = app.data?.groups || []) {
  return groups.map(function (group) { return '<option value="' + esc(group.id) + '" ' + (group.id === selected ? 'selected' : '') + '>' + esc(group.name) + ' · ' + esc(group.id) + '</option>'; }).join('');
}

function openVirtualKeyModal(groupId) {
  const groups = (app.data?.groups || []).filter(canCreateVirtualKey);
  openModal({
    title: '新建虚拟 API Key', subtitle: '客户端使用此 Key 访问所选分组，转发时使用上游凭证。', icon: 'key',
    body: '<form class="form-grid" data-form="virtual-key">' +
      '<div class="field"><label for="access-key-group">归属分组</label><select class="select" id="access-key-group" name="group">' + groupSelectOptions(groupId, groups) + '</select></div>' +
      '<div class="field"><label for="access-key-label">标签</label><input class="input" id="access-key-label" name="label" maxlength="80" placeholder="例如：Claude Code 客户端"></div>' +
      '<div class="field"><label for="access-key-value">自定义 Key（可选）</label><input class="input" id="access-key-value" name="key" autocomplete="off" placeholder="留空自动生成 mr-..."><span class="field-hint">留空生成随机 Key；自定义值请使用连续字符。</span></div>' +
      keyExpiryField() +
      '<details class="field"><summary>用量与费用上限（可选）</summary>' + keyTokenLimitFields() + keyBillingLimitFields() + '</details>' +
      '<div class="form-error" role="alert"></div>' +
      '<div class="form-actions"><button class="btn btn-ghost" type="button" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit">' + icon('plus') + ' 创建 Key</button></div></form>',
  });
}

function openApiKeyModal(groupId) {
  const group = findGroup(groupId) || app.data?.groups?.[0];
  openModal({
    title: '添加直通 API Key', subtitle: '使用现有凭证接入所选分组。', icon: 'shield',
    body: '<form class="form-grid" data-form="api-key">' +
      '<div class="field"><label for="access-key-group">归属分组</label><select class="select" id="access-key-group" name="group">' + groupSelectOptions(groupId || app.data?.groups?.[0]?.id) + '</select></div>' +
      '<div class="field"><label for="access-key-label">标签</label><input class="input" id="access-key-label" name="label" maxlength="80" placeholder="例如：旧版 OpenAI SDK"></div>' +
      '<div class="field"><label for="access-key-value">客户端访问 Key <span class="req">*</span></label><input class="input" id="access-key-value" name="key" aria-describedby="direct-key-hint" type="password" autocomplete="off" required><span class="field-hint" id="direct-key-hint" data-direct-key-hint>' + directKeyHint(group) + '</span></div>' +
      '<div class="form-error" role="alert"></div>' +
      '<div class="form-actions"><button class="btn btn-ghost" type="button" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit">' + icon('plus') + ' 添加</button></div></form>',
    onMount(modal) {
      const select = modal.querySelector('[name="group"]');
      const hint = modal.querySelector('[data-direct-key-hint]');
      select.addEventListener('change', () => { hint.textContent = directKeyHint(findGroup(select.value)); });
    },
  });
}

function openKeyUsageModal(key, groupId) {
  if (!app.authenticated) return;
  const session = app.csrf;
  openModal({
    title: 'Key 用量与费用', subtitle: groupId + ' · ' + (key.label || key.masked || key.id), icon: 'activity',
    body: '<section data-key-usage role="status">正在加载用量…</section>',
    async onMount(modal) {
      const panel = modal.querySelector('[data-key-usage]');
      const current = () => panel.isConnected && app.authenticated && session === app.csrf;
      try {
        const result = await api('/api/token-usage?group=' + encodeURIComponent(groupId) + '&keyId=' + encodeURIComponent(key.id));
        if (!current()) return;
        const u = result.usage;
        if (!u?.today || !u.total || (u.billing !== undefined && !validBilling(u.billing))) throw new Error('用量数据无效');
        if (!u.billing) {
          panel.innerHTML = '<div class="token-usage-grid">' + tokenUsageCards(u) + '</div><p class="token-usage-note">服务端未返回已结算费用，请更新并重启 Modgaze 服务。</p>';
          return;
        }
        const caps = ['USD', 'CNY'].map(currency => {
          const cap = result.billingLimits?.[currency] ?? 0;
          return currency + ' ' + (cap === 0 ? '不限' : billingAmount(cap));
        }).join(' · ');
        panel.innerHTML = '<div class="token-usage-grid">' + tokenUsageCards(u) + billingCards(u.billing) + '</div><p class="token-usage-note">' + esc(u.day) + ' · ' + esc(u.timeZone) + ' · 累计金额上限：' + caps + '。上限按已结算费用检查，未计价用量和在途请求不代表上游实际费用。</p>';
      } catch {
        if (current()) panel.textContent = '暂时无法加载此 Key 的用量与费用，请重新打开以重试。';
      }
    },
  });
}
function openKeyLabelModal(key, source, groupId) {
  const isVirtual = source === 'virtual';
  const expiryField = isVirtual ? keyExpiryField(key) + keyTokenLimitFields(key.tokenLimits) + keyBillingLimitFields(key.billingLimits) : '';
  openModal({
    title: isVirtual ? '编辑密钥' : '重命名密钥', subtitle: '标签只用于本地识别，不影响鉴权。', icon: 'edit', size: 'narrow',
    body: '<form class="form-grid" data-form="key-label" data-billing-currencies="' + ['USD', 'CNY'].filter(c => key.billingLimits?.[c] > 0).join(',') + '" data-group="' + esc(groupId) + '" data-source="' + esc(source) + '" data-key-id="' + esc(key.id) + '"><div class="field"><label>标签</label><input class="input" name="label" value="' + esc(key.label || '') + '" maxlength="80" autofocus></div>' + expiryField + '<div class="form-error" role="alert"></div><div class="form-actions"><button class="btn btn-ghost" type="button" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit">' + icon('check') + ' 保存</button></div></form>',
  });
}

function openCloneModal(group) {
  openModal({
    title: '克隆分组', subtitle: '复制路由与模型，重新生成虚拟 Key；不会复制直通 Key。', icon: 'copy', size: 'narrow',
    body: '<form class="form-grid" data-form="clone-group" data-group="' + esc(group.id) + '"><div class="field"><label>新分组 ID</label><input class="input" name="id" value="' + esc(group.id + '-copy') + '" required pattern="[A-Za-z0-9][A-Za-z0-9._\\-]{0,63}"></div><div class="field"><label>展示名称</label><input class="input" name="name" value="' + esc((group.name || group.id) + ' 副本') + '"></div>' + (group.type !== 'merged' ? '<label class="field span-2">克隆使用的上游 Key（可选）<input class="input" name="cloneUpstreamKey" type="password" autocomplete="off"><span class="field-hint">仅有直通 Key 的源分组，请在这里填写上游凭证；新分组将生成独立的虚拟 Key。</span></label>' : '') + keyExpiryField() + keyTokenLimitFields() + keyBillingLimitFields() + '<div class="info-box">' + icon('key') + '<span>克隆会复用上游 Key 与模型，并为新分组生成新的虚拟 Key，避免和原分组冲突。</span></div><div class="form-error" role="alert"></div><div class="form-actions"><button class="btn btn-ghost" type="button" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit">' + icon('copy') + ' 克隆</button></div></form>',
  });
}

function openBackupModal() {
  openModal({
    title: '创建配置备份', subtitle: '备份包含完整密钥，文件权限 0600。', icon: 'archive', size: 'narrow',
    body: '<form class="form-grid" data-form="backup-create"><div class="field"><label>备份标签</label><input class="input" name="label" maxlength="24" placeholder="例如 before-cleanup" autofocus><span class="field-hint">标签会写入文件名，仅支持字母、数字、短横线。</span></div><div class="form-error" role="alert"></div><div class="form-actions"><button class="btn btn-ghost" type="button" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit">' + icon('archive') + ' 创建备份</button></div></form>',
  });
}

function passwordPrompt(options) {
  return new Promise(function (resolve) {
    let settled = false;
    let input;
    const finish = function (value) {
      if (settled) return;
      settled = true;
      closeModal();
      resolve(value);
    };
    openModal({
      title: options.title || '验证管理员密码',
      subtitle: options.subtitle || '',
      icon: 'shield',
      size: 'narrow',
      danger: Boolean(options.danger),
      body: '<form id="password-prompt-form"><div class="danger-copy" style="font-size:13px;line-height:1.7">' + (options.message || '') + '</div>' +
        '<div class="field mt-3"><label for="prompt-password">管理员密码</label><input class="input" id="prompt-password" name="password" type="password" autocomplete="current-password" required></div>' +
        '<div class="form-error mt-3" role="alert"></div></form>',
      footer: '<button class="btn btn-ghost" type="button" data-action="close-modal">取消</button><button class="btn ' + (options.danger ? 'btn-danger' : 'btn-primary') + '" type="submit" form="password-prompt-form">' + esc(options.confirmLabel || '验证') + '</button>',
      onClose: function () {
        if (input) input.value = '';
        if (!settled) { settled = true; resolve(null); }
      },
    });
    const form = $('#password-prompt-form');
    input = $('#prompt-password');
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      const password = input.value;
      if (!password) {
        const error = form.querySelector('.form-error');
        error.textContent = '请输入管理员密码';
        error.classList.add('show');
        return;
      }
      finish(password);
    });
  });
}

function openSecretModal(key, options) {
  const opts = options || {};
  if (!app.authenticated || (Object.hasOwn(opts, 'session') && opts.session !== app.csrf)) return;
  const label = opts.label || '新密钥';
  openModal({
    title: label, subtitle: '请复制并保存到你的客户端配置中。密钥不会再次通过创建接口返回。', icon: 'key',
    body: '<div class="secret-display"><code id="secret-value">' + esc(key) + '</code><button class="btn btn-sm" data-action="copy-secret">' + icon('copy') + ' 复制</button></div>' +
      (opts.group ? '<div class="info-box mt-3">' + icon('link') + '<span>分组 <b>' + esc(opts.group) + '</b> · Base URL <code class="mono">' + esc(routerV1()) + '</code> · 模型 ' + esc((opts.models || []).slice(0, 6).join(', ')) + ((opts.models || []).length > 6 ? ' 等' : '') + '</span></div>' : '') +
      '<div class="warning-box mt-3">' + icon('alert') + '<span>这是可直接访问本机路由的凭证，请只交给可信客户端。丢失后可在「本地密钥」里轮换或删除。</span></div>',
    footer: '<button class="btn btn-primary" data-action="close-modal">完成</button>',
  });
  // openModal first closes the previous dialog, which clears modalSecret.
  app.modalSecret = key;
}

export { openCommandPalette, renderCommandList, focusCommand, nextGroupId, openCreateGroupModal, openEditGroupModal, openRouteModal, openModelModal, openBulkModelsModal, groupSelectOptions, openKeyUsageModal, openVirtualKeyModal, openApiKeyModal, openKeyLabelModal, openCloneModal, openBackupModal, openSecretModal, passwordPrompt };
import {poolEditor, mountPool} from './merged-editor.js';
