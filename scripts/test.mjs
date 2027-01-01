import { run } from 'node:test';
import { spec } from 'node:test/reporters';
const portable = process.argv.includes('--portable');
const installed = !portable && Boolean(process.env.DSH_INSTALL_DIR && process.env.DSH_PROFILE_DIR)
  && (!process.env.DSH_INSTALL_DIR.includes('.asar') || Boolean(process.versions.electron));
if (process.argv.includes('--require-installed') && !installed) {
  console.error('Installed DSH checks were required. Use the installed runtime (Desktop: Electron as Node) and the DSH installation paths.');
  process.exit(1);
}
if (installed) await import('./runtime-hook.mjs');
const files = ['tests/client.test.mjs', 'tests/release.test.mjs', 'tests/retire-antigravity.test.mjs',
  'tests/agy-acp-client.test.mjs', 'tests/agy-session.test.mjs', 'tests/agy-host.test.mjs', 'tests/agy-quota-host.test.mjs', 'tests/subscription-quota.test.mjs', 'tests/agy-client.test.mjs', 'tests/agy-release-status.test.mjs',
  'tests/agy-turn-context.test.mjs', 'tests/agy-turn-options.test.mjs', 'tests/agy-turn-session.test.mjs', 'tests/agy-turn-executor.test.mjs',
  'tests/agy-native-trial-auth.test.mjs', 'tests/agy-native-trial.test.mjs', 'tests/agy-subscription-cli.test.mjs', 'tests/agy-local-runtime.test.mjs', 'tests/agy-local-gc.test.mjs',
  'tests/v030-gemini6-portable.test.mjs', 'tests/agy-local-file-links.test.mjs', 'tests/agy-local-background.test.mjs', 'tests/agy-tool-cards.test.mjs',
  'tests/remote-quota-host.test.mjs', 'tests/remote-quota-client.test.mjs', 'tests/codex-taste-host.test.mjs', 'tests/agy-local-reminder-context.test.mjs', 'tests/agy-local-usage-diag.test.mjs', 'tests/catalog-freshness.test.mjs', 'tests/codex-cache.test.mjs', 'tests/model-visibility.test.mjs'];
if (installed) files.push('tests/integration.test.mjs', 'tests/session-window-installed.test.mjs', 'tests/office-policy-installed.test.mjs', 'tests/retired-preset.test.mjs', 'tests/subscriptions-upstream.test.mjs', 'tests/codex-taste-installed.test.mjs',
  'tests/agy-native-agent.test.mjs', 'tests/agy-native-cache.test.mjs', 'tests/agy-subscription-host.test.mjs',
  'tests/agy-v0418-installed.test.mjs', 'tests/agy-subscription-rollback.test.mjs', 'tests/agy-local-persona.test.mjs', 'tests/agy-local-background-host.test.mjs', 'tests/agy-local-chat.test.mjs', 'tests/agy-local-drain.test.mjs', 'tests/agy-local-schedule.test.mjs', 'tests/agy-local-reminder-installed.test.mjs', 'tests/agy-local-subagents.test.mjs', 'tests/agy-local-cache-stability-installed.test.mjs', 'tests/agy-local-plugin.test.mjs', 'tests/agy-local-ux-installed.test.mjs', 'tests/v030-gemini6-installed.test.mjs');
else console.log('Running portable checks. Installed Desktop verification requires Electron as Node and DSH installation paths.');
if (installed) {
  const { readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { version } = JSON.parse(await readFile(join(process.env.DSH_INSTALL_DIR, 'package.json'), 'utf8'));
  // These historical experiments inject the exact retired rc.5 source bytes.
  // Stock session recovery and all production bridge checks above run on both.
  const historical = ['native-composer', 'native-turn', 'turn-boundaries', 'turn-uploads'].map(id => `tests/agy-${id}.test.mjs`);
  if (version === '0.2.2-rc.5') files.push(...historical);
  else console.log(`Host ${version}: not applicable (rc.5 source-pinned trials): ${historical.join(', ')}`);
}
const stream = run({ files, isolation: 'none' });
stream.on('test:fail', () => { process.exitCode = 1; });
stream.compose(spec).pipe(process.stdout);
