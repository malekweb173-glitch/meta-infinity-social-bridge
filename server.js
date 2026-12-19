const express = require('express');
const { chromium } = require('playwright');

const app = express();
app.use(express.json({ limit: '5mb' }));

const PORT = Number(process.env.PORT || 10000);
const BRIDGE_SECRET = process.env.BRIDGE_SECRET || '';
const PROXY_URL = process.env.BRIDGE_PROXY_URL || '';
const MAX_CONCURRENT_CONTEXTS = 10;
const IDLE_TTL_MS = 15 * 60 * 1000;

const PLATFORM_URLS = {
  meta: 'https://m.facebook.com/login',
  google: 'https://accounts.google.com/ServiceLogin?continue=https://ads.google.com/',
  tiktok: 'https://www.tiktok.com/login/phone-or-email/email',
  snapchat: 'https://accounts.snapchat.com/accounts/v2/login',
  x: 'https://x.com/i/flow/login',
  pinterest: 'https://www.pinterest.com/login/',
};

const LOGIN_SELECTORS = {
  meta: {
    user: 'input[name="email"], input#m_login_email, input[type="text"]',
    pass: 'input[name="pass"], input#m_login_password, input[type="password"]',
    submit: 'button[name="login"], button[type="submit"], input[type="submit"]',
  },
  google: {
    user: 'input[type="email"], input#identifierId',
    nextAfterUser: '#identifierNext button, button:has-text("Next"), button:has-text("التالي")',
    pass: 'input[type="password"]',
    submit: '#passwordNext button, button:has-text("Next"), button:has-text("التالي")',
  },
  tiktok: {
    user: 'input[name="username"], input[type="text"], input[type="email"]',
    pass: 'input[type="password"]',
    submit: 'button[type="submit"]',
  },
  snapchat: {
    user: 'input[name="accountIdentifier"], input[type="text"], input[type="email"]',
    nextAfterUser: 'button[type="submit"]',
    pass: 'input[type="password"]',
    submit: 'button[type="submit"]',
  },
  x: {
    user: 'input[autocomplete="username"], input[name="text"]',
    nextAfterUser: 'button:has-text("Next"), button:has-text("التالي")',
    pass: 'input[name="password"], input[type="password"]',
    submit: 'button[data-testid="LoginForm_Login_Button"], button:has-text("Log in"), button:has-text("تسجيل الدخول")',
  },
  pinterest: {
    user: 'input#email, input[name="id"], input[type="email"]',
    pass: 'input#password, input[name="password"], input[type="password"]',
    submit: 'button[type="submit"]',
  },
};

// Single shared Chromium process (~120MB) + isolated BrowserContext (~25MB) per tenant
let sharedBrowser = null;
let browserLaunching = null;
const sessions = new Map();

function checkAuth(req, res, next) {
  if (!BRIDGE_SECRET) return next();
  const provided = req.headers['x-bridge-secret'] || '';
  if (provided !== BRIDGE_SECRET) {
    return res.status(401).json({ ok: false, error: 'Unauthorized bridge secret' });
  }
  return next();
}

async function getSharedBrowser() {
  if (sharedBrowser && sharedBrowser.isConnected()) {
    return sharedBrowser;
  }
  if (browserLaunching) {
    return browserLaunching;
  }
  const launchOpts = {
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-default-apps',
      '--disable-sync',
      '--disable-translate',
      '--mute-audio',
      '--no-first-run',
      '--disable-blink-features=AutomationControlled',
      '--renderer-process-limit=2',
    ],
  };
  if (PROXY_URL) {
    launchOpts.proxy = { server: PROXY_URL };
  }
  browserLaunching = chromium.launch(launchOpts).then((b) => {
    sharedBrowser = b;
    b.on('disconnected', () => {
      sharedBrowser = null;
      sessions.clear();
    });
    browserLaunching = null;
    return b;
  }).catch((err) => {
    browserLaunching = null;
    throw err;
  });
  return browserLaunching;
}

async function closeSession(sessionKey) {
  const s = sessions.get(sessionKey);
  if (!s) return;
  sessions.delete(sessionKey);
  try {
    await s.context.close();
  } catch (_) {}
}

async function evictIfNeeded() {
  const now = Date.now();
  for (const [key, s] of sessions.entries()) {
    if (now - s.lastActive > IDLE_TTL_MS) {
      await closeSession(key);
    }
  }
  if (sessions.size >= MAX_CONCURRENT_CONTEXTS) {
    let oldestKey = null;
    let oldestTime = Infinity;
    for (const [key, s] of sessions.entries()) {
      if (s.lastActive < oldestTime) {
        oldestTime = s.lastActive;
        oldestKey = key;
      }
    }
    if (oldestKey) {
      await closeSession(oldestKey);
    }
  }
}

setInterval(() => {
  evictIfNeeded().catch(() => {});
}, 60 * 1000).unref();

async function isLoggedIn(platform, page, context) {
  const url = (page.url() || '').toLowerCase();
  const cookies = await context.cookies();
  const names = new Set(cookies.map((c) => c.name));

  if (platform === 'meta') {
    return names.has('c_user') && names.has('xs') && !url.includes('/login') && !url.includes('/checkpoint');
  }
  if (platform === 'google') {
    return (names.has('SID') || names.has('SSID')) && (url.includes('ads.google.com') || url.includes('myaccount.google.com'));
  }
  if (platform === 'tiktok') {
    return (names.has('sessionid') || names.has('sid_tt')) && !url.includes('/login');
  }
  if (platform === 'x') {
    return names.has('auth_token') && !url.includes('/login');
  }
  if (platform === 'snapchat') {
    return url.includes('ads.snapchat.com') || (names.has('sc-a-session') && !url.includes('/login'));
  }
  if (platform === 'pinterest') {
    return names.has('_pinterest_sess') && !url.includes('/login');
  }
  return false;
}

async function detectPageDiagnostic(platform, page) {
  const url = (page.url() || '').toLowerCase();
  const alertText = await page.evaluate(() => {
    const selectors = [
      '[role="alert"]',
      '#login_error',
      '[data-sigil="m_login_notice"]',
      '[aria-live="assertive"]',
      '.Ekjuhf',
    ];
    for (const s of selectors) {
      const el = document.querySelector(s);
      if (el && el.innerText && el.innerText.trim().length > 2) {
        return el.innerText.trim();
      }
    }
    return '';
  }).catch(() => '');

  const snippet = String(alertText || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  const otpInput = await page.$('input[name="approvals_code"], input[name="code"], input[autocomplete="one-time-code"], input[name="pin"], input[type="tel"]').catch(() => null);
  const needsOtp = Boolean(otpInput) || url.includes('checkpoint') || url.includes('two_factor') || url.includes('challenge');
  return { url, snippet, needsOtp, hasOtpInput: Boolean(otpInput) };
}

async function takeFastScreenshot(page) {
  const buf = await page.screenshot({ type: 'jpeg', quality: 65 });
  return buf.toString('base64');
}

async function createIsolatedSession(sessionKey, platform, storageState, locale) {
  await closeSession(sessionKey);
  await evictIfNeeded();

  const browser = await getSharedBrowser();
  const lang = locale === 'en' ? 'en-US' : 'ar-EG';
  const contextOptions = {
    viewport: { width: 920, height: 620 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    locale: lang,
    extraHTTPHeaders: {
      'Accept-Language': locale === 'en' ? 'en-US,en;q=0.9' : 'ar-EG,ar;q=0.9,en-US;q=0.8,en;q=0.7',
    },
  };
  if (storageState && typeof storageState === 'object') {
    contextOptions.storageState = storageState;
  }

  const context = await browser.newContext(contextOptions);
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    if (!window.chrome) window.chrome = { runtime: {} };
  });

  const page = await context.newPage();
  page.setDefaultTimeout(20000);

  // Only block heavy audio/video media; keep fonts so Arabic text renders properly
  await page.route('**/*', (route) => {
    if (route.request().resourceType() === 'media') {
      return route.abort();
    }
    return route.continue();
  });

  const entry = { context, page, platform, lastActive: Date.now() };
  sessions.set(sessionKey, entry);
  return entry;
}

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'meta-infinity-social-bridge',
    sessions: sessions.size,
    browser_alive: Boolean(sharedBrowser && sharedBrowser.isConnected()),
  });
});

app.post('/session/login', checkAuth, async (req, res) => {
  const { session_key: sessionKey, platform = 'meta', email, password, storage_state: storageState = null, locale = 'ar' } = req.body || {};
  if (!sessionKey || !email || !password) {
    return res.status(400).json({ ok: false, error: 'Missing required fields' });
  }

  try {
    const entry = await createIsolatedSession(sessionKey, platform, storageState, locale);
    const { page, context } = entry;
    const targetUrl = PLATFORM_URLS[platform] || PLATFORM_URLS.meta;
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 22000 }).catch(() => {});
    await page.waitForTimeout(800);

    if (await isLoggedIn(platform, page, context)) {
      return res.json({ ok: true, connected: true, storage_state: await context.storageState() });
    }

    const sel = LOGIN_SELECTORS[platform] || LOGIN_SELECTORS.meta;
    const userField = page.locator(sel.user).first();
    await userField.waitFor({ state: 'visible', timeout: 12000 });
    await userField.click();
    await userField.fill(String(email));

    if (sel.nextAfterUser) {
      const nextBtn = page.locator(sel.nextAfterUser).first();
      await nextBtn.click().catch(() => userField.press('Enter'));
    }

    const passField = page.locator(sel.pass).first();
    const passVisible = await passField.waitFor({ state: 'visible', timeout: 10000 }).then(() => true).catch(() => false);
    if (!passVisible) {
      const diag = await detectPageDiagnostic(platform, page);
      return res.json({
        ok: true,
        connected: false,
        needs_otp: diag.needsOtp,
        otp_prompt: diag.snippet || null,
        error: diag.snippet || null,
        url: diag.url,
      });
    }

    await passField.click();
    await passField.fill(String(password));
    const submitLocator = page.locator(
      platform === 'meta'
        ? 'button[name="login"], input[name="login"], div[role="button"]:has-text("تسجيل الدخول"), div[role="button"]:has-text("Log in"), button[type="submit"], input[type="submit"]'
        : sel.submit
    ).first();

    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 7000 }).catch(() => {}),
      submitLocator.click().catch(() => passField.press('Enter')),
    ]);
    await page.waitForTimeout(2000);

    if (await isLoggedIn(platform, page, context)) {
      return res.json({ ok: true, connected: true, storage_state: await context.storageState() });
    }

    const diag = await detectPageDiagnostic(platform, page);
    return res.json({
      ok: true,
      connected: false,
      needs_otp: diag.needsOtp,
      otp_prompt: diag.needsOtp ? (diag.snippet || null) : null,
      error: !diag.needsOtp ? (diag.snippet || null) : null,
      url: diag.url,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: String(err && err.message ? err.message : err) });
  }
});

app.post('/session/otp', checkAuth, async (req, res) => {
  const { session_key: sessionKey, platform = 'meta', code } = req.body || {};
  const entry = sessions.get(sessionKey);
  if (!entry || entry.page.isClosed()) {
    return res.status(404).json({ ok: false, error: 'Session expired. Please sign in again.' });
  }

  try {
    entry.lastActive = Date.now();
    const { page, context } = entry;
    const otpInput = await page.$('input[name="approvals_code"], input[name="code"], input[autocomplete="one-time-code"], input[name="pin"], input[type="tel"], input[type="text"]');
    if (otpInput) {
      await otpInput.fill(String(code || ''));
      await page.keyboard.press('Enter');
      await page.waitForTimeout(2500);
    }

    // Handle "Save browser" / "Continue" prompt after 2FA on Meta
    for (let i = 0; i < 2; i++) {
      if (await isLoggedIn(platform, page, context)) break;
      const continueBtn = await page.$('button[name="submit[Continue]"], button[value="Continue"], button[type="submit"], input[type="submit"]');
      if (continueBtn) {
        await continueBtn.click().catch(() => {});
        await page.waitForTimeout(2000);
      }
    }

    if (await isLoggedIn(platform, page, context)) {
      return res.json({ ok: true, connected: true, storage_state: await context.storageState() });
    }

    const diag = await detectPageDiagnostic(platform, page);
    return res.json({
      ok: true,
      connected: false,
      needs_otp: diag.needsOtp,
      otp_prompt: diag.snippet || null,
      error: !diag.needsOtp ? (diag.snippet || null) : null,
      url: diag.url,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: String(err && err.message ? err.message : err) });
  }
});

app.post('/session/start', checkAuth, async (req, res) => {
  const { session_key: sessionKey, platform = 'meta', storage_state: storageState = null, locale = 'ar' } = req.body || {};
  if (!sessionKey) {
    return res.status(400).json({ ok: false, error: 'Missing session_key' });
  }

  try {
    let entry = sessions.get(sessionKey);
    if (!entry || entry.platform !== platform || entry.page.isClosed()) {
      entry = await createIsolatedSession(sessionKey, platform, storageState, locale);
      const targetUrl = PLATFORM_URLS[platform] || PLATFORM_URLS.meta;
      await entry.page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 22000 }).catch(() => {});
      await entry.page.waitForTimeout(700);
    }
    entry.lastActive = Date.now();

    const connected = await isLoggedIn(platform, entry.page, entry.context);
    const screenshot = await takeFastScreenshot(entry.page);
    const payload = {
      ok: true,
      session_key: sessionKey,
      platform,
      connected,
      url: entry.page.url(),
      screenshot,
    };
    if (connected) {
      payload.storage_state = await entry.context.storageState();
    }
    return res.json(payload);
  } catch (err) {
    await closeSession(sessionKey);
    return res.status(500).json({ ok: false, error: String(err && err.message ? err.message : err) });
  }
});

app.get('/session/viewport/:sessionKey', checkAuth, async (req, res) => {
  const { sessionKey } = req.params;
  const entry = sessions.get(sessionKey);
  if (!entry || entry.page.isClosed()) {
    return res.status(404).json({ ok: false, error: 'Session expired or not started' });
  }
  try {
    entry.lastActive = Date.now();
    const connected = await isLoggedIn(entry.platform, entry.page, entry.context);
    const screenshot = await takeFastScreenshot(entry.page);
    const payload = {
      ok: true,
      connected,
      url: entry.page.url(),
      screenshot,
    };
    if (connected) {
      payload.storage_state = await entry.context.storageState();
    }
    return res.json(payload);
  } catch (err) {
    return res.status(500).json({ ok: false, error: String(err && err.message ? err.message : err) });
  }
});

app.post('/session/input/:sessionKey', checkAuth, async (req, res) => {
  const { sessionKey } = req.params;
  const entry = sessions.get(sessionKey);
  if (!entry || entry.page.isClosed()) {
    return res.status(404).json({ ok: false, error: 'Session not found' });
  }

  const { type, x, y, text, key } = req.body || {};
  try {
    entry.lastActive = Date.now();
    if (type === 'click' && typeof x === 'number' && typeof y === 'number') {
      await entry.page.mouse.click(Math.round(x), Math.round(y));
    } else if (type === 'type' && typeof text === 'string' && text.length > 0) {
      await entry.page.keyboard.type(text, { delay: 12 });
    } else if (type === 'key' && typeof key === 'string' && key.length > 0) {
      await entry.page.keyboard.press(key);
    } else if (type === 'reload') {
      await entry.page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
    }

    await entry.page.waitForTimeout(300);
    const connected = await isLoggedIn(entry.platform, entry.page, entry.context);
    const screenshot = await takeFastScreenshot(entry.page);
    const payload = {
      ok: true,
      connected,
      url: entry.page.url(),
      screenshot,
    };
    if (connected) {
      payload.storage_state = await entry.context.storageState();
    }
    return res.json(payload);
  } catch (err) {
    return res.status(500).json({ ok: false, error: String(err && err.message ? err.message : err) });
  }
});

app.post('/session/logout/:sessionKey', checkAuth, async (req, res) => {
  const { sessionKey } = req.params;
  await closeSession(sessionKey);
  return res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`Meta Infinity Social Bridge running on port ${PORT}`);
});
