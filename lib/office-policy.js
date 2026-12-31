import { lstatSync } from 'node:fs';
import { join } from 'node:path';

// Read the active profile, never the working directory or another DSH profile.
export function isOfficeProfile(dir = process.env.DSH_PROFILE_DIR) {
  if (!dir) return false;
  try {
    lstatSync(join(dir, 'office-profile.json'));
    return true;
  } catch (error) {
    // A damaged or unreadable marker must not enable the personal defaults.
    return error?.code !== 'ENOENT';
  }
}

export function subscriptionPolicy(dir, config, defaultPort) {
  const office = isOfficeProfile(dir);
  const pool = config.pool ?? {};
  const manualPools = [pool.families, pool.tiers].some(group => Object.values(group ?? {}).some(rows => rows.length));
  const auto = pool.autoAccounts ?? (office ? pool.autoFamilies ?? pool.enabled === true : true);
  const enabled = pool.enabled ?? (auto || manualPools || !office);
  return {
    office,
    pool: { ...pool, enabled, autoAccounts: enabled && auto },
    imageAccountPool: config.imageAccountPool ?? (!office && enabled && auto),
    allowCodexCredits: config.allowCodexCredits ?? !office,
    remoteQuotaPort: config.remoteQuotaPort ?? (office ? 0 : defaultPort),
  };
}
