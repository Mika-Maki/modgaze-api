import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const esc = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
const unesc = value => value.replace(/&(amp|lt|gt|quot|#39);/g, (_, code) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" }[code]));
const plain = value => JSON.parse(JSON.stringify(value));
const attribute = (html, name) => unesc(html.match(new RegExp('(?:^|\\s)' + name + '="([^"]*)"'))?.[1] || '');
const source = await readFile(new URL('../public/assets/js/reasoning.js', import.meta.url), 'utf8');
const { renderReasoningEditor, mountReasoningEditor, reasoningFromForm } = vm.runInNewContext(
  source.replace(/^import .*;$/gm, '').replace(/export function /g, 'function ') +
  ';({ renderReasoningEditor, mountReasoningEditor, reasoningFromForm });', { esc },
);

// Minimal DOM boundary driven by the shipped HTML. No duplicate model-to-row logic.
function fixture(model = {}) {
  const html = renderReasoningEditor(model), rows = [], listeners = {};
  const editorTag = html.match(/<div[^>]+data-reasoning-editor[^>]*>/)[0];
  const empty = { hidden: /<span[^>]+data-reasoning-empty[^>]* hidden/.test(html), style: {} };
  const legacy = { hidden: false, style: {} };
  const add = { dataset: { reasoningAction: 'add' }, disabled: /data-reasoning-action="add" disabled/.test(html) };
  const radios = [...html.matchAll(/<input type="radio" name="reasoningPreset"[^>]*>/g)].map(([tag]) => ({
    name: 'reasoningPreset', value: attribute(tag, 'value'), checked: / checked/.test(tag),
  }));
  const manual = { hidden: /data-reasoning-manual hidden/.test(html), style: {} };
  const preview = { textContent: html.match(/data-reasoning-preview[^>]*>([^<]*)/)?.[1] };
  const editor = {
    dataset: { reasoningOriginal: attribute(editorTag, 'data-reasoning-original') },
    querySelector(selector) {
      if (selector === '[name="reasoningPreset"]:checked') return radios.find(r => r.checked);
      if (selector === '[data-reasoning-manual]') return manual;
      if (selector === '[data-reasoning-preview]') return preview;
      if (selector === '[data-reasoning-row]') return rows[0] || null;
      if (selector === '[data-reasoning-empty]') return empty;
      if (selector === '[data-reasoning-legacy]') return legacy;
      if (selector === '[data-reasoning-action="add"]') return add;
      if (selector === '[data-reasoning-rows]') return { insertAdjacentHTML: (_, fragment) => append(fragment) };
      return null;
    },
    querySelectorAll: () => rows,
    addEventListener(type, listener) { (listeners[type] ||= []).push(listener); },
    contains: element => element.outside !== true,
  };
  function append(fragment) {
    for (const fragmentRow of fragment.split(/(?=<div class="inline-toggle" data-reasoning-row)/).slice(fragment.includes('data-reasoning-editor') ? 1 : 0)) {
      if (!fragmentRow.includes('data-reasoning-row')) continue;
      const fields = {};
      const row = {
        dataset: { reasoningIndex: attribute(fragmentRow, 'data-reasoning-index') },
        querySelector(selector) {
          if (selector === '[data-reasoning-choice]') return fields.client.select;
          return fields[selector.match(/data-reasoning-level="([^"]+)"/)?.[1]] || null;
        },
        remove() { rows.splice(rows.indexOf(row), 1); },
      };
      for (const [, side, fieldHtml] of fragmentRow.matchAll(/<div class="field" data-reasoning-level="([^"]+)">([\s\S]*?)<\/div>/g)) {
        const options = [...fieldHtml.matchAll(/<option([^>]*)>/g)].map(match => ({ value: attribute(match[1], 'value'), selected: / selected(?:\s|$)/.test(match[1]) }));
        const inputTag = fieldHtml.match(/<input[^>]*>/)[0];
        const input = { value: attribute(inputTag, 'value'), hidden: / hidden/.test(inputTag), style: {}, focus() { this.focused = true; } };
        const select = {
          value: options.find(option => option.selected)?.value ?? options[0].value,
          focus() { this.focused = true; }, matches: selector => selector === '[data-reasoning-choice]',
          closest: () => fields[side],
        };
        fields[side] = { select, input, querySelector: selector => selector === '[data-reasoning-choice]' ? select : input };
      }
      row.fields = fields;
      rows.push(row);
    }
  }
  append(html);
  const form = { querySelector: selector => selector === '[data-reasoning-editor]' ? editor : null };
  function click(action, row, outside = false) {
    const button = action === 'add' ? add : { dataset: { reasoningAction: action }, closest: () => row };
    button.outside = outside;
    for (const listener of listeners.click || []) listener({ target: { closest: () => button } });
  }
  function choose(row, side, value, custom) {
    const field = rows[row].fields[side];
    field.select.value = value;
    if (custom !== undefined) field.input.value = custom;
    for (const listener of listeners.change || []) listener({ target: field.select });
  }
  function selectPreset(value) {
    const next = radios.find(r => r.value === value);
    assert.ok(next, 'preset choice rendered: ' + value);
    for (const radio of radios) radio.checked = radio === next;
    for (const listener of listeners.change || []) listener({ target: next });
  }
  return { html, form, editor, rows, listeners, empty, legacy, add, click, choose, selectPreset, manual, preview, result: () => plain(reasoningFromForm(form)) };
}

test('reasoning editor uses named levels, editable mapping rows and escaped custom values without a raw JSON editor', () => {
  const h = fixture({ reasoningEfforts: { low: 'low', medium: 'high', '<img src=x onerror=alert(1)>': 'a"b' } });
  assert.equal(h.rows.length, 3);
  for (const text of ['客户端等级', '上游等级', '低（low）', '中（medium）', '高（high）', '自定义等级', '添加等级映射']) assert.ok(h.html.includes(text));
  assert.doesNotMatch(h.html, /<textarea|reasoningEfforts JSON|<img/);
  assert.equal(h.rows[2].fields.client.input.value, '<img src=x onerror=alert(1)>');
  assert.equal(h.rows[2].fields.upstream.input.value, 'a"b');
});

test('unchanged mappings preserve null, custom and complex values plus independent available levels', () => {
  const model = {
    reasoningEfforts: { off: null, low: 'minimal', fast: { budget_tokens: 1024 }, medium: 4096, high: false, custom: ['adaptive'] },
    availableReasoningEfforts: ['native-fast', 'native-deep'],
  };
  const h = fixture(model);
  assert.deepEqual(h.result(), { ...model, reasoningPreset: null });
  assert.match(h.html, /空值（保留声明）/);
  assert.match(h.html, /保留现有高级值（对象）/);
  assert.equal(h.rows[2].fields.upstream.select.value, '@preserve');
});

test('available-only models, legacy arrays and explicit empty arrays survive edits to unrelated fields', () => {
  for (const model of [
    { reasoningEfforts: null, availableReasoningEfforts: ['low', 'low'] },
    { reasoningEfforts: { low: '' }, availableReasoningEfforts: null },
    { reasoningEfforts: null, availableReasoningEfforts: ['low', 'native'] },
    { reasoningEfforts: ['low', 'high'], availableReasoningEfforts: null },
    { reasoningEfforts: [], availableReasoningEfforts: [] },
    { reasoningEfforts: {}, availableReasoningEfforts: ['low'] },
    { reasoningEfforts: null, availableReasoningEfforts: null },
  ]) assert.deepEqual(fixture(model).result(), { ...model, reasoningPreset: null });
  const h = fixture({ availableReasoningEfforts: ['low', 'high'] });
  h.choose(0, 'upstream', 'minimal');
  assert.deepEqual(h.result(), { reasoningPreset: null, reasoningEfforts: { low: 'minimal', high: 'high' }, availableReasoningEfforts: ['low', 'high'] });
});

test('edited mapping updates both fields while retaining unrelated advanced values', () => {
  const h = fixture({ reasoningEfforts: { off: null, low: { budget_tokens: 1024 }, high: 'high' }, availableReasoningEfforts: ['old'] });
  h.choose(2, 'client', '@custom', ' deep ');
  h.choose(2, 'upstream', '@custom', ' native-high ');
  assert.deepEqual(h.result(), {
    reasoningPreset: null,
    reasoningEfforts: { off: null, low: { budget_tokens: 1024 }, deep: 'native-high' },
    availableReasoningEfforts: ['off', 'low', 'deep'],
  });
  h.choose(1, 'upstream', 'minimal');
  assert.equal(h.result().reasoningEfforts.low, 'minimal');
});

test('duplicate client names, empty mapping sides and unsafe keys are rejected', () => {
  for (const bad of ['__proto__', 'prototype', 'constructor']) {
    const h = fixture({ reasoningEfforts: { low: 'low' } });
    h.choose(0, 'client', '@custom', bad);
    assert.throws(h.result, /不可使用/);
  }
  for (const side of ['client', 'upstream']) {
    const h = fixture({ reasoningEfforts: { low: 'low' } });
    h.choose(0, side, '@custom', '   ');
    assert.throws(h.result, /不能为空/);
  }
  const h = fixture({ reasoningEfforts: { low: 'low', medium: 'high' } });
  h.choose(1, 'client', '@custom', ' low ');
  assert.throws(h.result, /重复/);
});

test('mount adds and removes rows locally, toggles custom controls and is idempotent', () => {
  const h = fixture();
  mountReasoningEditor(h.form);
  mountReasoningEditor(h.form);
  assert.equal(h.listeners.click.length, 1);
  h.click('add', null, true);
  assert.equal(h.rows.length, 0);
  h.click('add');
  assert.equal(h.rows.length, 1);
  assert.equal(h.empty.hidden, true);
  assert.equal(h.rows[0].fields.client.select.focused, true);
  assert.throws(h.result, /不能为空/);
  h.choose(0, 'client', '@custom', 'custom-effort');
  assert.equal(h.rows[0].fields.client.input.hidden, false);
  assert.equal(h.rows[0].fields.client.input.style.display, '');
  assert.equal(h.rows[0].fields.client.input.focused, true);
  h.choose(0, 'upstream', '@null');
  assert.deepEqual(h.result(), { reasoningPreset: null, reasoningEfforts: { 'custom-effort': null }, availableReasoningEfforts: ['custom-effort'] });
  h.choose(0, 'client', 'low');
  assert.equal(h.rows[0].fields.client.input.hidden, true);
  assert.equal(h.rows[0].fields.client.input.style.display, 'none');
  h.click('remove', h.rows[0]);
  assert.equal(h.empty.hidden, false);
  assert.deepEqual(h.result(), { reasoningPreset: null, reasoningEfforts: null, availableReasoningEfforts: null });
});

test('deleting all existing mappings clears the mapping and available list', () => {
  const h = fixture({ reasoningEfforts: { low: 'low' }, availableReasoningEfforts: ['low'] });
  mountReasoningEditor(h.form);
  h.click('remove', h.rows[0]);
  assert.deepEqual(h.result(), { reasoningPreset: null, reasoningEfforts: null, availableReasoningEfforts: null });
});

test('unsupported legacy shapes remain intact until the explicit replacement action', () => {
  const model = { reasoningEfforts: [{ name: 'deep', budget: 4096 }], availableReasoningEfforts: null };
  const h = fixture(model);
  assert.deepEqual(h.result(), { ...model, reasoningPreset: null });
  mountReasoningEditor(h.form);
  h.click('add');
  assert.equal(h.rows.length, 0);
  h.click('reset');
  assert.equal(h.add.disabled, false);
  assert.equal(h.legacy.hidden, true);
  assert.deepEqual(h.result(), { reasoningPreset: null, reasoningEfforts: null, availableReasoningEfforts: null });
  h.click('add');
  h.choose(0, 'client', 'high');
  h.choose(0, 'upstream', 'max');
  assert.deepEqual(h.result(), { reasoningPreset: null, reasoningEfforts: { high: 'max' }, availableReasoningEfforts: ['high'] });
});

test('presets are opt-in overlays: level lists, off mapping, and edited manual values survive switching and reopening', () => {
  const h = fixture({ reasoningEfforts: { low: { budget: 123 }, high: 'deep' }, availableReasoningEfforts: ['upstream'] });
  assert.equal(h.result().reasoningPreset, null);
  assert.match(h.html, /OpenAI Standard/);
  assert.match(h.html, /OpenAI Light/);
  mountReasoningEditor(h.form);
  h.choose(1, 'upstream', 'max');
  const manual = h.result();
  for (const [preset, levels] of [
    ['openai-standard', 'off、low、medium、high、xhigh、max'], ['openai-light', 'off、low、medium、high、max'],
  ]) {
    h.selectPreset(preset);
    assert.equal(h.manual.hidden, true);
    assert.ok(h.preview.textContent.includes(levels));
    assert.match(h.preview.textContent, /off → none/);
    assert.deepEqual(h.result(), { ...manual, reasoningPreset: preset });
    const reopened = fixture(h.result());
    assert.equal(reopened.manual.hidden, true);
    assert.deepEqual(reopened.result(), h.result());
    mountReasoningEditor(reopened.form);
    reopened.selectPreset('');
    assert.deepEqual(reopened.result(), manual);
  }
  h.selectPreset('');
  assert.equal(h.manual.hidden, false);
  assert.deepEqual(h.result(), manual);
});

test('never infer a preset from model identity, matching levels, or advanced legacy declarations', () => {
  const levels = ['off', 'low', 'medium', 'high', 'xhigh', 'max'];
  for (const metadata of [
    { reasoningEfforts: Object.fromEntries(levels.map(l => [l, l === 'off' ? 'none' : l])), availableReasoningEfforts: levels },
    { reasoningEfforts: [{ effort: 'deep' }], availableReasoningEfforts: [] },
    { reasoningEfforts: null, availableReasoningEfforts: null },
  ]) {
    const h = fixture({ id: 'openai-standard', ...metadata });
    assert.deepEqual(h.result(), { ...metadata, reasoningPreset: null });
    mountReasoningEditor(h.form);
    h.selectPreset('openai-light');
    assert.deepEqual(h.result(), { ...metadata, reasoningPreset: 'openai-light' });
    h.selectPreset('');
    assert.deepEqual(h.result(), { ...metadata, reasoningPreset: null });
  }
});

test('add and edit send the chosen preset or explicit null to the model API', async () => {
  const forms = await readFile(new URL('../public/assets/js/forms.js', import.meta.url), 'utf8');
  const calls = [];
  const handleSubmit = vm.runInNewContext(forms.replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"];[ \t]*$/gm, '')
    .replace(/export\s*\{[^}]+\};/g, '').replace(/export (?=(async )?function)/g, '') + '\nhandleSubmit', {
    FormData: class { get(k) { return k === 'id' ? 'alias' : null; } getAll() { return []; } },
    app: {}, findGroup: () => ({ models: [] }), PROTOCOLS: [], reasoningFromForm, closeModal() {}, loadState() {}, toast() {},
    api: (path, request) => calls.push(plain({ path, ...request })),
  });
  for (const [modelId, method] of [['', 'POST'], ['alias', 'PATCH']]) {
    const manual = { reasoningEfforts: { high: { budget: 123 } }, availableReasoningEfforts: ['native'] };
    const h = fixture(manual);
    h.form.dataset = { form: 'model', group: 'demo', modelId };
    mountReasoningEditor(h.form);
    for (const preset of ['openai-standard', 'openai-light', '']) {
      h.selectPreset(preset);
      await handleSubmit({ preventDefault() {}, target: { closest: () => h.form } });
      const request = calls.pop();
      assert.equal(request.method, method);
      assert.equal(request.path, '/api/groups/demo/models' + (modelId ? '/alias' : ''));
      const payload = modelId ? request.body : request.body.model;
      assert.equal(payload.reasoningPreset, preset || null);
      assert.deepEqual(payload.reasoningEfforts, manual.reasoningEfforts);
      assert.deepEqual(payload.availableReasoningEfforts, manual.availableReasoningEfforts);
    }
  }
});

test('unrelated forms preserve metadata and broken original state cannot silently erase it', () => {
  assert.deepEqual(plain(reasoningFromForm({ querySelector: () => null })), {});
  const h = fixture({ reasoningEfforts: { low: 'low' } });
  h.editor.dataset.reasoningOriginal = '{bad';
  assert.throws(h.result, /重新打开/);
});
