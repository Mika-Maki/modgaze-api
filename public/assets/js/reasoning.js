import { esc } from './core.js';

const EFFORTS = [
  ['none', '不思考'], ['off', '关闭'], ['minimal', '最低'], ['low', '低'],
  ['medium', '中'], ['high', '高'], ['xhigh', '更高'], ['max', '最高'], ['auto', '自动'],
];
const PRESETS = {
  'openai-standard': { label: 'OpenAI Standard', levels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'] },
  'openai-light': { label: 'OpenAI Light', levels: ['off', 'low', 'medium', 'high', 'max'] },
};
const CUSTOM = '@custom';
const NULL_VALUE = '@null';
const PRESERVE = '@preserve';
const unsafeKeys = new Set(['__proto__', 'prototype', 'constructor']);
const mounted = new WeakSet();

function initialRows(original) {
  const mapping = original.reasoningEfforts;
  if (mapping && typeof mapping === 'object' && !Array.isArray(mapping)) return Object.entries(mapping);
  const levels = mapping ?? original.availableReasoningEfforts;
  if (levels == null) return [];
  if (Array.isArray(levels) && levels.every(level => typeof level === 'string')) {
    return levels.map(level => [level, level]);
  }
  return null;
}

function levelField(side, value) {
  const label = side === 'client' ? '客户端等级' : '上游等级';
  const complex = side === 'upstream' && value !== null && typeof value !== 'string';
  const known = EFFORTS.some(([key]) => key === value);
  const custom = typeof value === 'string' && value !== '' && !known;
  const selected = complex ? PRESERVE : value === null ? NULL_VALUE : custom ? CUSTOM : value;
  const option = (key, text) => '<option value="' + esc(key) + '"' + (selected === key ? ' selected' : '') + '>' + esc(text) + '</option>';
  return '<div class="field" data-reasoning-level="' + side + '"><label>' + label + '</label>' +
    '<select class="select" data-reasoning-choice aria-label="' + label + '">' +
    option('', '选择等级') + EFFORTS.map(([key, text]) => option(key, text + '（' + key + '）')).join('') +
    option(CUSTOM, '自定义等级…') +
    (side === 'upstream' ? option(NULL_VALUE, '空值（保留声明）') : '') +
    (complex ? option(PRESERVE, '保留现有高级值（' + (Array.isArray(value) ? '数组' : typeof value === 'object' ? '对象' : typeof value === 'number' ? '数值' : '布尔值') + '）') : '') +
    '</select><input class="input" data-reasoning-custom aria-label="自定义' + label + '" value="' +
    esc(custom ? value : '') + '" placeholder="输入上游声明的等级名称"' + (custom ? '' : ' hidden style="display:none"') + '></div>';
}

function renderRow(client, upstream, index) {
  return '<div class="inline-toggle" data-reasoning-row data-reasoning-index="' + index + '" style="align-items:stretch;flex-direction:column">' +
    '<div class="form-grid two w-full">' + levelField('client', client) + levelField('upstream', upstream) + '</div>' +
    '<button class="btn btn-ghost btn-sm" type="button" data-reasoning-action="remove" aria-label="删除这条思考等级映射">删除映射</button></div>';
}

function presetControls(preset) {
  const radio = (value, label) => '<label class="checkbox-row"><input type="radio" name="reasoningPreset" value="' + value + '"' +
    (value === preset ? ' checked' : '') + '> ' + label + '</label>';
  return '<fieldset class="field"><legend>思考等级预设</legend><div class="chip-row">' +
    radio('', '自定义（不使用预设）') + Object.entries(PRESETS).map(([key, { label }]) => radio(key, label)).join('') +
    '</div><span class="field-hint" data-reasoning-preview role="status" aria-live="polite">' + presetHint(preset) + '</span></fieldset>';
}

function presetHint(preset) {
  if (!preset) return '使用手工配置或上游目录声明，不应用预设。';
  return '声明等级：' + PRESETS[preset].levels.join('、') + '。Chat / Responses 请求中，off → none，其他等级按原名传递；预设不添加默认等级。切回自定义可恢复手工配置。';
}

export function renderReasoningEditor(model = {}) {
  const original = { reasoningEfforts: model?.reasoningEfforts ?? null, availableReasoningEfforts: model?.availableReasoningEfforts ?? null };
  const preset = Object.hasOwn(PRESETS, model?.reasoningPreset) ? model.reasoningPreset : '';
  const entries = initialRows(original);
  const blocked = entries === null;
  return '<div class="field span-2" data-reasoning-editor data-reasoning-original="' + esc(JSON.stringify(original)) + '"' +
    (blocked ? ' data-reasoning-blocked="true"' : '') + '>' + presetControls(preset) +
    '<div class="field" data-reasoning-manual' + (preset ? ' hidden style="display:none"' : '') + '><label>思考等级映射</label>' +
    '<span class="field-hint">客户端等级 → 上游等级。可选择常用等级或填写自定义名称；用于模型目录声明，不会自动转换请求参数。空值保留原声明。</span>' +
    (blocked ? '<div class="field-hint" data-reasoning-legacy>现有高级配置会原样保留。需要重新配置时，可替换为等级映射。<button class="btn btn-ghost btn-sm" type="button" data-reasoning-action="reset">替换为等级映射</button></div>' : '') +
    '<div class="settings-stack" data-reasoning-rows>' + (entries || []).map(([client, upstream], index) => renderRow(client, upstream, index)).join('') + '</div>' +
    '<span class="field-hint" data-reasoning-empty' + (blocked || entries?.length ? ' hidden style="display:none"' : '') + '>未声明思考等级；可添加映射。</span>' +
    '<div><button class="btn btn-ghost btn-sm" type="button" data-reasoning-action="add"' + (blocked ? ' disabled' : '') + '>添加等级映射</button></div></div></div>';
}

function updateEmpty(editor) {
  const empty = editor.querySelector('[data-reasoning-empty]');
  if (empty) {
    empty.hidden = Boolean(editor.querySelector('[data-reasoning-row]'));
    empty.style.display = empty.hidden ? 'none' : '';
  }
}

export function mountReasoningEditor(form) {
  const editor = form?.querySelector('[data-reasoning-editor]');
  if (!editor || mounted.has(editor)) return;
  mounted.add(editor);
  editor.addEventListener('click', event => {
    const button = event.target.closest('[data-reasoning-action]');
    if (!button || !editor.contains(button) || button.disabled) return;
    const action = button.dataset.reasoningAction;
    if (action === 'add') {
      editor.querySelector('[data-reasoning-rows]').insertAdjacentHTML('beforeend', renderRow('', '', 'new'));
      updateEmpty(editor);
      const rows = editor.querySelectorAll('[data-reasoning-row]');
      rows[rows.length - 1]?.querySelector('[data-reasoning-choice]')?.focus();
    } else if (action === 'remove') {
      button.closest('[data-reasoning-row]')?.remove();
      updateEmpty(editor);
    } else if (action === 'reset') {
      editor.dataset.reasoningReset = 'true';
      const legacy = editor.querySelector('[data-reasoning-legacy]');
      legacy.hidden = true;
      legacy.style.display = 'none';
      editor.querySelector('[data-reasoning-action="add"]').disabled = false;
      updateEmpty(editor);
    }
  });
  editor.addEventListener('change', event => {
    if (event.target.name === 'reasoningPreset') {
      // Keep the manual DOM (including drafts and opaque legacy values) intact.
      const preset = event.target.value;
      const manual = editor.querySelector('[data-reasoning-manual]');
      manual.hidden = Boolean(preset);
      manual.style.display = manual.hidden ? 'none' : '';
      editor.querySelector('[data-reasoning-preview]').textContent = presetHint(preset);
      return;
    }
    if (!event.target.matches('[data-reasoning-choice]')) return;
    const input = event.target.closest('[data-reasoning-level]').querySelector('[data-reasoning-custom]');
    input.hidden = event.target.value !== CUSTOM;
    input.style.display = input.hidden ? 'none' : '';
    if (!input.hidden) input.focus();
  });
}

function readLevel(row, side, entries) {
  const field = row.querySelector('[data-reasoning-level="' + side + '"]');
  const selected = field.querySelector('[data-reasoning-choice]').value;
  if (selected === CUSTOM) return field.querySelector('[data-reasoning-custom]').value;
  if (side === 'upstream' && selected === NULL_VALUE) return null;
  if (side === 'upstream' && selected === PRESERVE) {
    const index = row.dataset.reasoningIndex;
    if (!/^(0|[1-9][0-9]*)$/.test(index) || !entries?.[Number(index)]) throw new Error('无法读取原思考等级值，请重新打开编辑窗口');
    return entries[Number(index)][1];
  }
  return selected;
}

export function reasoningFromForm(form) {
  const editor = form?.querySelector('[data-reasoning-editor]');
  // Older forms without this section must not erase existing model metadata.
  if (!editor) return {};
  let original;
  try { original = JSON.parse(editor.dataset.reasoningOriginal); }
  catch { throw new Error('无法读取原思考等级配置，请重新打开编辑窗口'); }
  // Presets overlay the manual declaration; the public catalog derives the
  // effective mapping. Never replace the stored manual configuration with it.
  original.reasoningPreset = editor.querySelector('[name="reasoningPreset"]:checked').value || null;
  const initial = initialRows(original);
  if (initial === null && editor.dataset.reasoningReset !== 'true') return original;
  const entries = Array.from(editor.querySelectorAll('[data-reasoning-row]'), row => [
    readLevel(row, 'client', initial), readLevel(row, 'upstream', initial),
  ]);
  if (editor.dataset.reasoningReset !== 'true' && JSON.stringify(entries) === JSON.stringify(initial)) return original;
  const map = {};
  for (const [index, [rawClient, rawUpstream]] of entries.entries()) {
    const client = rawClient.trim();
    const upstream = typeof rawUpstream === 'string' ? rawUpstream.trim() : rawUpstream;
    if (!client || upstream === '') throw new Error('第 ' + (index + 1) + ' 条思考等级映射不能为空；不需要的行请删除');
    if (unsafeKeys.has(client)) throw new Error('思考等级名称不可使用：' + client);
    if (Object.hasOwn(map, client)) throw new Error('客户端思考等级重复：' + client);
    map[client] = upstream;
  }
  const available = Object.keys(map);
  return {
    reasoningPreset: original.reasoningPreset,
    reasoningEfforts: available.length ? map : null,
    availableReasoningEfforts: available.length ? available : null,
  };
}
