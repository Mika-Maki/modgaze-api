import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTokenUsageStore } from '../src/token-usage.mjs';

const args = process.argv.slice(2);
const directory = args[0] === '--directory' ? args.splice(0, 2)[1] : fileURLToPath(new URL('../run/token-usage/', import.meta.url));
const [command, requestId, input, output, cached] = args;
const count = value => /^\d+$/.test(value) && Number.isSafeInteger(Number(value));
let store;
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
    const result = await store.finishChatStream({ requestId, outcome: 'completed', usage });
    if (!result.found) throw new Error('No pending Chat stream with that request ID');
    if (result.state !== 'completed') throw new Error('This request requires the upstream cached token count');
    console.log(JSON.stringify({ requestId, state: result.state }));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await store?.close();
}
