import { ext } from './browser';

/**
 * Host origins the extension needs. Must stay in sync with `host_permissions`
 * in scripts/build.mjs (enforced by tests/unit/manifest-build.test.ts).
 *
 * Firefox MV3 lets users revoke host permissions at any time from about:addons
 * (and older Firefox releases did not grant them at install), so the extension
 * must check for them at runtime rather than assume they are present.
 */
export const REQUIRED_HOST_ORIGINS = [
  'https://idp.cc.huji.ac.il/*',
  'https://gauth.huji.ac.il/*',
  'https://moodle.huji.ac.il/*',
  'https://moodle2.cs.huji.ac.il/*'
] as const;

export const HOST_PERMISSION_MISSING = 'host_permission_missing';

/** Returns true when every given origin is granted. Assumes granted if the API is unavailable. */
export async function hasHostPermissions(
  origins: readonly string[] = REQUIRED_HOST_ORIGINS
): Promise<boolean> {
  const api = ext.permissions;
  if (!api?.contains) return true;
  try {
    return await api.contains({ origins: [...origins] });
  } catch {
    return true;
  }
}

/**
 * Prompts the user to grant all required host origins.
 * Firefox only shows the prompt when this is called synchronously from a user
 * gesture handler, so callers must not `await` anything before invoking it.
 */
export function requestHostPermissions(): Promise<boolean> {
  const api = ext.permissions;
  if (!api?.request) return Promise.resolve(false);
  return Promise.resolve(api.request({ origins: [...REQUIRED_HOST_ORIGINS] })).catch(() => false);
}
