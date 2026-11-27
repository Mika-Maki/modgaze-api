import { normalizePricing } from './billing.mjs';

// The same rules apply when editing through the admin API or loading a file.
// Store only the name of the process environment variable, never its contents.
export function applyModelOptions(target, input) {
  if (Object.hasOwn(input, 'fernetKey')) throw new Error('Fernet 密钥只能通过环境变量设置');
  if (input.pricing !== undefined) {
    if (input.pricing === null) delete target.pricing;
    else target.pricing = normalizePricing(input.pricing);
  }
  if (input.systemPrompt !== undefined) {
    const prompt = input.systemPrompt;
    if (prompt !== null && (typeof prompt !== 'string' || prompt.length > 65536)) throw new Error('模型系统提示词必须是不超过 65536 字符的文本');
    if (prompt?.trim()) target.systemPrompt = prompt;
    else delete target.systemPrompt;
  }
  if (input.responseCompatibility !== undefined) {
    if (typeof input.responseCompatibility !== 'boolean') throw new Error('响应兼容开关必须是布尔值');
    target.responseCompatibility = input.responseCompatibility;
  }
  if (input.fernetKeyEnv !== undefined) {
    const name = input.fernetKeyEnv;
    if (name === '' || name === null) delete target.fernetKeyEnv;
    else {
      if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) throw new Error('Fernet 密钥只能填写环境变量名');
      target.fernetKeyEnv = name;
    }
  }
}
