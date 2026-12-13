import { promises as fs } from 'node:fs';
import path from 'node:path';

// Update only the existing Xingchi provider. Never print credentials or config contents.
const args = process.argv.slice(2);
const configIndex = args.indexOf('--config');
const profile = process.env.USERPROFILE || process.env.HOME;
const configDir = process.env.XDG_CONFIG_HOME || (profile && path.join(profile, '.config'));
const configFile = configIndex >= 0 ? args[configIndex + 1] : configDir && path.join(configDir, 'opencode', 'opencode.json');
const providerIndex = args.indexOf('--provider');
const providerID = providerIndex >= 0 ? args[providerIndex + 1] : 'xingchi';
const port = Number(process.env.PORT || 8787);

try {
  if (!configFile || !providerID || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid arguments');
  const raw = await fs.readFile(configFile, 'utf8');
  const config = JSON.parse(raw);
  const provider = config.providers?.[providerID];
  if (!provider) throw new Error('Existing V2 provider not found');
  const url = `http://127.0.0.1:${port}/v1`;
  const settings = provider.settings || {};
  if (settings.baseURL === url && settings.transport === 'http' && settings.encoding === 'none' && settings.headerTimeout === false) {
    console.log('OpenCode already points to the local proxy.');
  } else {
    if (!/^https?:\/\/(?:api\.xingchiapi\.com|127\.0\.0\.1)(?::\d+)?(?:\/|$)/.test(settings.baseURL || '')) {
      throw new Error('Provider is not using a recognized Xingchi endpoint');
    }
    const backup = `${configFile}.xingchi-proxy-backup-${Date.now()}`;
    await fs.writeFile(backup, raw, { flag: 'wx', mode: 0o600 });
    provider.settings = { ...settings, baseURL: url, transport: 'http', encoding: 'none', headerTimeout: false };
    config.$schema ??= 'https://opencode.ai/config.json';
    const temp = `${configFile}.xingchi-proxy-${process.pid}.tmp`;
    try {
      await fs.writeFile(temp, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      await fs.rename(temp, configFile);
    } finally { await fs.unlink(temp).catch(() => {}); }
    console.log(`Updated ${providerID}: ${url}`);
    console.log(`Backup: ${backup}`);
    console.log('OpenCode watches configuration changes. Use /reload if needed.');
  }
} catch {
  console.error('Setup failed. Check --config and --provider. The config must be JSON with an existing V2 Xingchi provider.');
  process.exitCode = 1;
}
