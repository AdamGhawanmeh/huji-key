import { ext } from '../shared/browser';
import { runIdpAutoLogin } from './idp-login-core';

void runIdpAutoLogin(document).catch(() => {});

// storage.onChanged does not deliver 'session' changes to content scripts in
// Firefox, so the background worker messages us after a successful unlock.
ext.runtime.onMessage.addListener((msg: { type?: string }) => {
  if (msg?.type === 'CREDENTIALS_UNLOCKED') {
    void runIdpAutoLogin(document).catch(() => {});
  }
  return false;
});
