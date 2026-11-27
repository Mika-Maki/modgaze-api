import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
const core = await readFile(new URL('../public/assets/js/core.js', import.meta.url), 'utf8');
const helpers = core.slice(core.indexOf('function readableError'), core.indexOf('async function api(')).replaceAll('export function', 'function');
const { readableError, parseEditableJson } = vm.runInNewContext(helpers + ';({readableError,parseEditableJson})');
test('structured failures retain detail and retry guidance', () => {
  assert.match(readableError({message:'请求较频繁',status:429,retryAfter:12,detail:'管理写入限流'}), /管理写入限流\n.*12 秒/);
  assert.match(readableError({message:'连接失败',network:true}), /当前输入已保留/);
});
test('JSON errors identify original text position and editable field', () => {
  const text = '  {\n"a": !}';
  assert.throws(() => parseEditableJson(text, '默认参数', 'defaults'), error => {
    assert.equal(error.field, 'defaults');
    assert.equal(error.offset, text.indexOf('!'));
    assert.match(error.message, /第 2 行/);
    return true;
  });
  assert.equal(parseEditableJson('{"a":1}').a, 1);
});

test('field errors expand collapsed sections, associate inline help and clear on correction', async () => {
  const source = await readFile(new URL('../public/assets/js/forms.js', import.meta.url), 'utf8');
  const snippet = source.slice(source.indexOf('function fieldError('), source.indexOf('function setBusy('));
  const listeners = {}, attributes = { 'aria-describedby': 'existing-hint' };
  const doc = { createElement(tag) { return { tagName: tag.toUpperCase(), children: [], append(...nodes) { this.children.push(...nodes); }, remove() { this.removed = true; } }; } };
  const form = { querySelector() { throw new Error('should stay local'); } };
  const section = { tagName: 'DETAILS', open: false, parentElement: form };
  const field = { name: 'defaults', ownerDocument: doc, parentElement: section,
    getAttribute: name => attributes[name], setAttribute: (name, value) => { attributes[name] = value; }, removeAttribute: name => { delete attributes[name]; },
    insertAdjacentElement(position, node) { this.errorNode = node; },
    addEventListener(name, handler) { listeners[name] = handler; }, removeEventListener(name) { delete listeners[name]; },
    focus() { this.focused = true; }, scrollIntoView() {}, setSelectionRange(start) { this.offset = start; },
  };
  form.elements = [field];
  const { setFormError } = vm.runInNewContext(snippet + ';({setFormError})', { readableError });
  setFormError(form, { field: 'defaults', message: 'JSON 格式有误', detail: '第 2 行', offset: 4 });
  assert.equal(section.open, true);
  assert.equal(field.focused, true);
  assert.equal(field.offset, 4);
  assert.match(attributes['aria-describedby'], /^existing-hint field-error-/);
  assert.equal(field.errorNode.children[1].tagName, 'DETAILS');
  listeners.input();
  assert.equal(attributes['aria-describedby'], 'existing-hint');
  assert.equal(attributes['aria-invalid'], undefined);
  assert.equal(field.errorNode.removed, true);
});
