import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { validateConfig } from '../src/config.mjs';
import { withPrivateFileTarget } from './private-files.mjs';

const path = fileURLToPath(new URL('../config/local.json', import.meta.url));
const exportPath = fileURLToPath(new URL('../config/virtual-keys.private.json', import.meta.url));

try {
  const updated = await withPrivateFileTarget(path, async target => {
    if (!target.original) throw new Error('Missing configuration');
    const config = JSON.parse(await target.original.readFile('utf8'));
    for (const group of config.groups) {
      if (group.type !== 'merged' && !group.upstreamApiKey) {
        if (group.apiKeys?.length !== 1) throw new Error('ambiguous');
        group.upstreamApiKey = group.apiKeys[0];
      }
      if (!group.virtualApiKeys?.length) group.virtualApiKeys = ['mr-' + randomBytes(32).toString('hex')];
    }
    // Resolve credentials only for validation. Both outputs retain env references.
    validateConfig(config);
    const clients = config.groups.map(g => ({ group: g.id, virtualApiKeys: g.virtualApiKeys, models: g.models.map(m => m.id) }));
    await withPrivateFileTarget(exportPath, async clientTarget => {
      const publishConfig = await target.stage(JSON.stringify(config, null, 2) + '\n');
      const publishExport = await clientTarget.stage(JSON.stringify(clients, null, 2) + '\n');
      await publishConfig();
      await publishExport();
    });
    return config.groups.length;
  });
  console.log(JSON.stringify({ updated, keys: '[REDACTED]', clientFile: 'config/virtual-keys.private.json', restartRequired: true }));
} catch {
  console.error('Virtual key setup failed. Check configuration and output paths, then rerun to export the saved keys.');
  process.exitCode = 1;
}
