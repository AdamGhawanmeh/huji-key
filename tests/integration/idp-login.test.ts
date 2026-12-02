import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runIdpAutoLogin } from '../../src/content/idp-login-core';
import { generateTotp } from '../../src/core/totp';

const FIXTURE = fs.readFileSync(path.resolve('tests/fixtures/huji-idp-login.html'), 'utf8');

function makeMemoryStorage() {
  let store: Record<string, unknown> = {};
  return {
    async get(keys?: string | string[] | null) {
      if (!keys) return { ...store };
      const out: Record<string, unknown> = {};
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        if (k in store) out[k] = store[k];
      }
      return out;
    },
    async set(items: Record<string, unknown>) {
      Object.assign(store, items);
    },
    async remove(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete store[k];
    },
    async clear() {
      store = {};
    }
  };
}

describe('HUJI IdP auto-login DOM integration', () => {
  const originalChrome = (globalThis as { chrome?: unknown }).chrome;
  const originalDocument = globalThis.document;
  let sendMessageMock: ReturnType<typeof vi.fn>;
  let localStorageMock: ReturnType<typeof makeMemoryStorage>;
  let loginGuardStore: unknown;
  let runtimeMessageListeners: Array<(msg: unknown) => unknown>;
  const READY_CREDS = {
    id9: '000000018',
    pin4: '0429',
    totpSecret: 'JBSWY3DPEHPK3PXP',
    issuer: 'HUJI',
    digits: 6,
    period: 30,
    algorithm: 'SHA-1'
  };

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as { chrome?: unknown }).chrome = originalChrome;
    globalThis.document = originalDocument;
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_700_000_010_000);
    localStorageMock = makeMemoryStorage();
    loginGuardStore = undefined;
    // Real browsers deny storage.session to content scripts (Firefox has no
    // setAccessLevel), so any direct access from the content script must fail.
    const deniedSession = {
      get: async () => {
        throw new Error('Access to storage is not allowed from this context.');
      },
      set: async () => {
        throw new Error('Access to storage is not allowed from this context.');
      }
    };
    sendMessageMock = vi.fn(async (msg: { type: string; guard?: unknown }) => {
      switch (msg.type) {
        case 'GET_CREDENTIALS_STATUS':
          return { ok: true, data: { status: 'ready', credentials: READY_CREDS } };
        case 'GET_LOGIN_GUARD':
          return {
            ok: true,
            data: loginGuardStore ?? { attempts: [], pausedUntilErrorCleared: false }
          };
        case 'SET_LOGIN_GUARD':
          loginGuardStore = msg.guard;
          return { ok: true, data: true };
        default:
          return { ok: true, data: true };
      }
    });
    runtimeMessageListeners = [];
    (globalThis as unknown as { chrome: unknown }).chrome = {
      storage: {
        local: localStorageMock,
        session: deniedSession,
        onChanged: { addListener: () => {} }
      },
      runtime: {
        sendMessage: sendMessageMock,
        openOptionsPage: vi.fn(),
        onMessage: {
          addListener: (fn: (msg: unknown) => unknown) => {
            runtimeMessageListeners.push(fn);
          }
        }
      }
    };
  });

  it('switches from SMS tab to OTP tab, fills ID and pin4+totp6, and clicks submit', async () => {
    const dom = new JSDOM(FIXTURE, {
      url: 'https://idp.cc.huji.ac.il/simplesaml/module.php/hujicc/login?AuthState=_abc123%3Afoo'
    });
    const doc = dom.window.document;

    // Simulate landing on SMS tab initially
    doc.getElementById('hujicc-otp-tab')?.classList.remove('active', 'show');
    doc.getElementById('hujicc-otp-tab')?.setAttribute('aria-selected', 'false');
    doc.getElementById('hujicc-otp')?.classList.remove('active', 'show');
    doc.getElementById('hujicc-sms-tab')?.classList.add('active', 'show');
    doc.getElementById('hujicc-sms')?.classList.add('active', 'show');

    const clicked = vi.fn();
    doc.getElementById('hujicc-captcha-btn-otp')?.addEventListener('click', (e) => {
      e.preventDefault();
      clicked();
    });

    const fixedNow = 1_700_000_010_000; // 10s into 30s window -> 20s left
    const expectedTotp = await generateTotp({ secret: 'JBSWY3DPEHPK3PXP', timestampMs: fixedNow });

    await runIdpAutoLogin(doc, { nowMs: fixedNow, recaptchaWaitMs: 0 });

    expect(doc.getElementById('hujicc-otp-tab')?.getAttribute('aria-selected')).toBe('true');
    expect((doc.getElementById('hujicc-otp-username') as HTMLInputElement).value).toBe('000000018');
    expect((doc.getElementById('hujicc-otp-password') as HTMLInputElement).value).toBe(
      `0429${expectedTotp}`
    );
    expect(clicked).toHaveBeenCalledTimes(1);
  });

  it('pauses auto-submit when page shows an error alert and allows one-click retry', async () => {
    const dom = new JSDOM(FIXTURE, {
      url: 'https://idp.cc.huji.ac.il/simplesaml/module.php/hujicc/login?AuthState=_err1%3Afoo'
    });
    const doc = dom.window.document;
    const errBox = doc.createElement('div');
    errBox.className = 'alert alert-danger';
    errBox.textContent = 'Invalid credentials';
    doc.getElementById('hujicc-form-otp')?.prepend(errBox);

    const clicked = vi.fn();
    doc.getElementById('hujicc-captcha-btn-otp')?.addEventListener('click', (e) => {
      e.preventDefault();
      clicked();
    });

    await runIdpAutoLogin(doc, { nowMs: 1_700_000_010_000, recaptchaWaitMs: 0 });
    expect(clicked).not.toHaveBeenCalled();
    const pill = doc.getElementById('huji-key-pill');
    expect(pill?.textContent).toMatch(/paused/i);

    const retryBtn = pill?.querySelector('button');
    expect(retryBtn).not.toBeNull();
    retryBtn?.click();
    await vi.waitFor(() => {
      expect(clicked).toHaveBeenCalledTimes(1);
    });
  });

  it('fills without submitting when autoSubmit is disabled and shows locked/unconfigured pills', async () => {
    const dom = new JSDOM(FIXTURE, {
      url: 'https://idp.cc.huji.ac.il/simplesaml/module.php/hujicc/login?AuthState=_noauto%3Afoo'
    });
    const doc = dom.window.document;
    const clicked = vi.fn();
    doc.getElementById('hujicc-captcha-btn-otp')?.addEventListener('click', (e) => {
      e.preventDefault();
      clicked();
    });

    await localStorageMock.set({ settings: { autoFill: true, autoSubmit: false } });
    await runIdpAutoLogin(doc, { nowMs: 1_700_000_010_000, recaptchaWaitMs: 0 });
    expect(clicked).not.toHaveBeenCalled();
    expect((doc.getElementById('hujicc-otp-username') as HTMLInputElement).value).toBe('000000018');
    expect(doc.getElementById('huji-key-pill')?.textContent).toMatch(/Filled ID \+ OTP/i);

    sendMessageMock.mockResolvedValueOnce({ ok: true, data: { status: 'locked' } });
    await runIdpAutoLogin(doc, { recaptchaWaitMs: 0 });
    expect(doc.getElementById('huji-key-pill')?.textContent).toMatch(/Locked/i);

    sendMessageMock.mockResolvedValueOnce({ ok: true, data: { status: 'unconfigured' } });
    await runIdpAutoLogin(doc, { recaptchaWaitMs: 0 });
    expect(doc.getElementById('huji-key-pill')?.textContent).toMatch(/Not configured/i);
  });

  it('re-runs auto-login when the worker broadcasts CREDENTIALS_UNLOCKED', async () => {
    const dom = new JSDOM(FIXTURE, {
      url: 'https://idp.cc.huji.ac.il/simplesaml/module.php/hujicc/login?AuthState=_unlock1%3Afoo'
    });
    const doc = dom.window.document;
    const origDocument = globalThis.document;
    const clicked = vi.fn();
    doc.getElementById('hujicc-captcha-btn-otp')?.addEventListener('click', (e) => {
      e.preventDefault();
      clicked();
    });

    sendMessageMock.mockResolvedValueOnce({ ok: true, data: { status: 'locked' } });

    try {
      globalThis.document = doc;
      vi.resetModules();
      await import('../../src/content/idp-login');

      await vi.waitFor(() => {
        expect(doc.getElementById('huji-key-pill')?.textContent).toMatch(/Locked/i);
      });
      expect(runtimeMessageListeners).toHaveLength(1);

      // Unrelated messages are ignored and do not keep the channel open
      expect(runtimeMessageListeners[0]?.({ type: 'SOMETHING_ELSE' })).toBe(false);
      expect(clicked).not.toHaveBeenCalled();

      runtimeMessageListeners[0]?.({ type: 'CREDENTIALS_UNLOCKED' });
      await vi.waitFor(() => {
        expect(clicked).toHaveBeenCalledTimes(1);
      });
      expect((doc.getElementById('hujicc-otp-username') as HTMLInputElement).value).toBe(
        '000000018'
      );
    } finally {
      globalThis.document = origDocument;
    }
  });

  it('records auto-submit attempts through the worker and never submits when the guard is unreachable', async () => {
    const dom = new JSDOM(FIXTURE, {
      url: 'https://idp.cc.huji.ac.il/simplesaml/module.php/hujicc/login?AuthState=_guard1%3Afoo'
    });
    const doc = dom.window.document;
    const clicked = vi.fn();
    doc.getElementById('hujicc-captcha-btn-otp')?.addEventListener('click', (e) => {
      e.preventDefault();
      clicked();
    });

    await runIdpAutoLogin(doc, { nowMs: 1_700_000_010_000, recaptchaWaitMs: 0 });
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(sendMessageMock).toHaveBeenCalledWith({ type: 'GET_LOGIN_GUARD' });
    expect(loginGuardStore).toMatchObject({
      attempts: [{ authStateKey: expect.any(String), timestamp: 1_700_000_010_000 }]
    });

    // Worker can't return the guard -> fill only, no submit
    sendMessageMock.mockImplementation(async (msg: { type: string }) =>
      msg.type === 'GET_LOGIN_GUARD'
        ? undefined
        : { ok: true, data: { status: 'ready', credentials: READY_CREDS } }
    );
    await runIdpAutoLogin(doc, { nowMs: 1_700_000_100_000, recaptchaWaitMs: 0 });
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(doc.getElementById('huji-key-pill')?.textContent).toMatch(/Filled ID \+ OTP/i);

    // Worker can't persist the attempt -> fill only, no submit
    sendMessageMock.mockImplementation(async (msg: { type: string }) => {
      if (msg.type === 'GET_LOGIN_GUARD') {
        return { ok: true, data: { attempts: [], pausedUntilErrorCleared: false } };
      }
      if (msg.type === 'SET_LOGIN_GUARD') return { ok: false, error: 'internal_error' };
      return { ok: true, data: { status: 'ready', credentials: READY_CREDS } };
    });
    await runIdpAutoLogin(doc, { nowMs: 1_700_000_200_000, recaptchaWaitMs: 0 });
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(doc.getElementById('huji-key-pill')?.textContent).toMatch(/Filled ID \+ OTP/i);
  });

  it('renders Setup button on unconfigured pill that sends OPEN_OPTIONS and survives messaging/storage rejections', async () => {
    const dom = new JSDOM(FIXTURE, {
      url: 'https://idp.cc.huji.ac.il/simplesaml/module.php/hujicc/login?AuthState=_setup1%3Afoo'
    });
    const doc = dom.window.document;

    sendMessageMock.mockResolvedValueOnce({ ok: true, data: { status: 'unconfigured' } });
    await runIdpAutoLogin(doc, { recaptchaWaitMs: 0 });

    const pill = doc.getElementById('huji-key-pill');
    const setupBtn = pill?.querySelector('button');
    expect(setupBtn?.textContent).toBe('Set up');

    sendMessageMock.mockRejectedValueOnce(new Error('worker restarting'));
    setupBtn?.click();
    await vi.waitFor(() => {
      expect(sendMessageMock).toHaveBeenLastCalledWith({ type: 'OPEN_OPTIONS' });
    });

    // Messaging rejection on GET_CREDENTIALS_STATUS resolves cleanly
    sendMessageMock.mockRejectedValueOnce(new Error('Extension context invalidated'));
    await expect(runIdpAutoLogin(doc, { recaptchaWaitMs: 0 })).resolves.toBeUndefined();

    // Storage rejection resolves cleanly
    localStorageMock.get = async () => {
      throw new Error('storage offline');
    };
    await expect(runIdpAutoLogin(doc, { recaptchaWaitMs: 0 })).resolves.toBeUndefined();
  });

  it('guards concurrent runIdpAutoLogin calls, disables Retry button on click, and updates pill when submit stays disabled', async () => {
    const dom = new JSDOM(FIXTURE, {
      url: 'https://idp.cc.huji.ac.il/simplesaml/module.php/hujicc/login?AuthState=_race1%3Afoo'
    });
    const doc = dom.window.document;

    let resolveMsg!: (v: unknown) => void;
    sendMessageMock.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveMsg = r;
        })
    );

    const p1 = runIdpAutoLogin(doc, { nowMs: 1_700_000_010_000, recaptchaWaitMs: 0 });
    const p2 = runIdpAutoLogin(doc, { nowMs: 1_700_000_010_000, recaptchaWaitMs: 0 });
    await vi.waitFor(() => {
      expect(sendMessageMock).toHaveBeenCalledTimes(1);
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(sendMessageMock).toHaveBeenCalledTimes(1);

    resolveMsg({ ok: true, data: { status: 'locked' } });
    await Promise.all([p1, p2]);

    // When submit button stays disabled (e.g. unresolved reCAPTCHA), pill should not stay stuck on Submitting
    const submitBtn = doc.getElementById('hujicc-captcha-btn-otp') as HTMLButtonElement;
    submitBtn.disabled = true;
    await runIdpAutoLogin(doc, { nowMs: 1_700_000_010_000, recaptchaWaitMs: 0 });
    expect(doc.getElementById('huji-key-pill')?.textContent).toMatch(/Filled ID \+ OTP/i);

    // Paused pill Retry button becomes disabled when clicked while runIdpAutoLogin is in flight
    const errBox = doc.createElement('div');
    errBox.className = 'alert alert-danger';
    errBox.textContent = 'Invalid credentials';
    doc.getElementById('hujicc-form-otp')?.prepend(errBox);

    await runIdpAutoLogin(doc, { nowMs: 1_700_000_010_000, recaptchaWaitMs: 0 });
    const retryBtn = doc.getElementById('huji-key-pill')?.querySelector('button') as HTMLButtonElement;
    expect(retryBtn).not.toBeNull();

    let resolveRetryMsg!: (v: unknown) => void;
    sendMessageMock.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveRetryMsg = r;
        })
    );
    retryBtn.click();
    expect(retryBtn.disabled).toBe(true);
    retryBtn.click();
    await vi.waitFor(() => {
      // 1 (locked) + 3 (status, get guard, set guard) + 2 (status, get guard) + 1 retry
      expect(sendMessageMock).toHaveBeenCalledTimes(7);
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(sendMessageMock).toHaveBeenCalledTimes(7);

    resolveRetryMsg({ ok: true, data: { status: 'locked' } });
    await vi.waitFor(() => {
      expect(doc.getElementById('huji-key-pill')?.textContent).toMatch(/Locked/i);
    });
  });
});
