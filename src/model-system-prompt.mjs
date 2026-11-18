import { createHash } from 'node:crypto';

// Keep server configuration out of metadata and client-side history. Injection
// takes place only after route selection and validation, on the upstream copy.
const bad = message => Object.assign(new Error(message), {status:400, type:'invalid_request_error'});
export function withModelSystemPrompt(body, prompt, protocol, path) {
  if (!prompt) return body;
  if (protocol === 'chat' && path === '/v1/chat/completions') {
    if (!Array.isArray(body.messages)) throw bad('messages must be an array');
    return {...body, messages:[{role:'system', content:prompt}, ...body.messages]};
  }
  if (protocol === 'responses' && (path === '/v1/responses' || path === '/v1/responses/compact')) {
    if (body.instructions != null && typeof body.instructions !== 'string') throw bad('instructions must be a string');
    return {...body, instructions:body.instructions == null ? prompt : prompt + '\n\n' + body.instructions};
  }
  if (protocol === 'messages') {
    if (Array.isArray(body.system)) return {...body, system:[{type:'text', text:prompt}, ...body.system]};
    if (body.system != null && typeof body.system !== 'string') throw bad('system must be a string or an array');
    return {...body, system:body.system == null ? prompt : prompt + '\n\n' + body.system};
  }
  if (protocol === 'google') {
    if (Object.hasOwn(body,'systemInstruction') && Object.hasOwn(body,'system_instruction')) throw bad('Ambiguous systemInstruction aliases');
    const key = Object.hasOwn(body,'system_instruction') ? 'system_instruction' : 'systemInstruction';
    const value = body[key];
    if (value != null && (typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.parts))) throw bad('systemInstruction must contain a parts array');
    return {...body, [key]:{...value, parts:[{text:prompt}, ...(value?.parts ?? [])]}};
  }
  return body;
}

// The ownership ledger keeps only a digest and length of the caller's text.
// A fetched response may outlive the model configuration used for creation.
const hash = text => createHash('sha256').update(text).digest('hex');
export function callerInstructions(value) {
  return typeof value === 'string' ? {length:value.length, digest:hash(value)} : {length:-1};
}
export function publicInstructions(value, echo) {
  if (typeof value !== 'string' || echo.length < 0 || echo.length > value.length) return null;
  const tail = value.slice(value.length - echo.length);
  return hash(tail) === echo.digest ? tail : null;
}
