import { access } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { openLogStore } from '../src/log-store.mjs';
import { fileURLToPath } from 'node:url';
import { createTokenUsageStore } from '../src/token-usage.mjs';

const args = process.argv.slice(2);
const directory = args[0] === '--directory' ? args.splice(0, 2)[1] : fileURLToPath(new URL('../run/token-usage/', import.meta.url));
const [command, requestId, input, output, cached] = args;
const count = value => /^\d+$/.test(value) && Number.isSafeInteger(Number(value));
let store, logs;
try {
  if (!directory || !(command === 'list' && args.length === 1 ||
      command === 'settle' && [4, 5].includes(args.length) && count(input) && count(output) && (cached === undefined || count(cached)))) {
    throw new Error('Usage: node scripts/reconcile-chat-usage.mjs [--directory PATH] list | settle REQUEST_ID INPUT_TOKENS OUTPUT_TOKENS [CACHED_TOKENS]');
  }
  await access(join(directory, 'usage.sqlite'));
  store = createTokenUsageStore({ directory });
  if (command === 'list') console.log(JSON.stringify(await store.listPendingChatStreams(), null, 2));
  else {
    const inputTokens = Number(input), outputTokens = Number(output);
    const usage = { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
    if (cached !== undefined) usage.cachedTokens = Number(cached);
    logs = await openLogStore({ directory: join(dirname(resolve(directory)), 'logs') });
    const result = await store.finishChatStream({ requestId, outcome: 'completed', usage, includeReceipt: true });
    if (!result.found) throw new Error('No pending Chat stream with that request ID');
    if (result.state !== 'completed') throw new Error('This request requires the upstream cached token count');
    const original = (await logs.query({ q: requestId, exact: true })).items.find(row => row.requestId === requestId);
    await logs.record({
      requestId, time: Date.now(), kind: 'reconciliation', action: 'chat.settle', protocol: 'chat',
      model: original?.model, group: original?.group, key: original?.key, usage, billing: result.receipt, ok: true,
    });
    await logs.flush();
    console.log(JSON.stringify({ requestId, state: result.state }));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  const closed = await Promise.allSettled([store?.close(), logs?.close()]);
  if (closed.some(result => result.status === 'rejected')) {
    console.error('Storage close failed. Verify the settlement and log before retrying.');
    process.exitCode = 1;
  }
}
