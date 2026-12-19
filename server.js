const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));

const PORT = process.env.PORT || 10000;
const BRIDGE_SECRET = process.env.BRIDGE_SECRET || '';
const SESSIONS_DIR = path.join(__dirname, 'sessions');
if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });

const PLATFORM_URLS = {
  meta: 'https://www.facebook.com/login',
  google: 'https://accounts.google.com/ServiceLogin?continue=https://ads.google.com/',
  tiktok: 'https://ads.tiktok.com/i18n/login',
  snapchat: 'https://accounts.snapchat.com/accounts/login',
  x: 'https://x.com/i/flow/login',
  pinterest: 'https://www.pinterest.com/login/',
};

// Strictly isolated per-tenant/per-branch/per-platform active contexts
const activeSessions = new Map();
let browserInstance = null;

async function getBrowser() {
  if (!browserInstance || !browserInstance.isConnected()) {
    browserInstance = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });
  }
  return browserInstance;
}

function sanitizeKey(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 96);
}

function storageFileFor(sessionKey) {
  return path.join(SESSIONS_DIR, `${sessionKey}.json`);
}

function authMiddleware(req, res, next) {
  if (!BRIDGE_SECRET) return next();
  const provided = req.headers['x-bridge-secret'] || req.query.secret || '';
  if (provided !== BRIDGE_SECRET) {
    return res.status(403).json({ ok: false, error: 'Unauthorized bridge client' });
  }
  next();
}

function detectLoggedIn(platform, url, cookies) {
  const u = (url || '').toLowerCase();
  const names = new Set((cookies || []).map(c => c.name));
  if (platform === 'meta') {
    return names.has('c_user') && names.has('xs') && !u.includes('/login');
  }
  if (platform === 'google') {
    return (names.has('SID') || names.has('SAPISID')) && u.includes('ads.google.com');
  }
  if (platform === 'tiktok') {
    return (names.has('sessionid') || names.has('sessionid_ads')) && !u.includes('/login');
  }
  if (platform === 'snapchat') {
    return names.has('sc-a-session') && !u.includes('/login');
  }
  if (platform === 'x') {
    return names.has('auth_token') && !u.includes('/flow/login');
  }
  if (platform === 'pinterest') {
    return names.has('_pinterest_sess') && !u.includes('/login');
  }
  return false;
}

app.get('/health', (req, res) => {
  res.json({ ok: true, service: 'meta-infinity-social-bridge', sessions: activeSessions.size });
});

app.post('/session/start', authMiddleware, async (req, res) => {
  try {
    const sessionKey = sanitizeKey(req.body.session_key);
    const platform = String(req.body.platform || 'meta').toLowerCase();
    if (!sessionKey || !PLATFORM_URLS[platform]) {
      return res.status(400).json({ ok: false, error: 'Invalid session_key or platform' });
    }

    if (activeSessions.has(sessionKey)) {
      const existing = activeSessions.get(sessionKey);
      const buf = await existing.page.screenshot({ type: 'jpeg', quality: 75 });
      return res.json({
        ok: true,
        connected: existing.connected,
        url: existing.page.url(),
        screenshot: `data:image/jpeg;base64,${buf.toString('base64')}`,
      });
    }

    const browser = await getBrowser();
    const stateFile = storageFileFor(sessionKey);
    const contextOptions = {
      viewport: { width: 960, height: 640 },
      locale: req.body.locale === 'ar' ? 'ar-AE' : 'en-US',
    };
    if (req.body.storage_state && typeof req.body.storage_state === 'object') {
      fs.writeFileSync(stateFile, JSON.stringify(req.body.storage_state));
      contextOptions.storageState = stateFile;
    } else if (fs.existsSync(stateFile)) {
      contextOptions.storageState = stateFile;
    }

    const context = await browser.newContext(contextOptions);
    const page = await context.newPage();
    await page.goto(PLATFORM_URLS[platform], { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});

    const cookies = await context.cookies();
    const connected = detectLoggedIn(platform, page.url(), cookies);
    let storageState = null;
    if (connected) {
      storageState = await context.storageState({ path: stateFile });
    }

    activeSessions.set(sessionKey, { context, page, platform, connected, updatedAt: Date.now() });
    const buf = await page.screenshot({ type: 'jpeg', quality: 65 });

    res.json({
      ok: true,
      connected,
      storage_state: storageState,
      url: page.url(),
      screenshot: `data:image/jpeg;base64,${buf.toString('base64')}`,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/session/viewport/:sessionKey', authMiddleware, async (req, res) => {
  try {
    const sessionKey = sanitizeKey(req.params.sessionKey);
    const entry = activeSessions.get(sessionKey);
    if (!entry) {
      const existsOnDisk = fs.existsSync(storageFileFor(sessionKey));
      return res.json({ ok: true, active: false, connected: existsOnDisk });
    }

    entry.updatedAt = Date.now();
    const cookies = await entry.context.cookies();
    const connected = detectLoggedIn(entry.platform, entry.page.url(), cookies);
    entry.connected = connected;

    let storageState = null;
    if (connected) {
      storageState = await entry.context.storageState({ path: storageFileFor(sessionKey) });
    }

    const buf = await entry.page.screenshot({ type: 'jpeg', quality: 65 });
    res.json({
      ok: true,
      active: true,
      connected,
      storage_state: storageState,
      url: entry.page.url(),
      screenshot: `data:image/jpeg;base64,${buf.toString('base64')}`,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/session/input/:sessionKey', authMiddleware, async (req, res) => {
  try {
    const sessionKey = sanitizeKey(req.params.sessionKey);
    const entry = activeSessions.get(sessionKey);
    if (!entry) return res.status(404).json({ ok: false, error: 'Session not active' });

    const { type, x, y, text, key } = req.body;
    if (type === 'click' && typeof x === 'number' && typeof y === 'number') {
      await entry.page.mouse.click(x, y);
      await entry.page.waitForTimeout(100);
    } else if (type === 'type' && typeof text === 'string') {
      await entry.page.keyboard.type(text, { delay: 5 });
    } else if (type === 'key' && typeof key === 'string') {
      await entry.page.keyboard.press(key);
      await entry.page.waitForTimeout(120);
    }

    const cookies = await entry.context.cookies();
    const connected = detectLoggedIn(entry.platform, entry.page.url(), cookies);
    entry.connected = connected;
    let storageState = null;
    if (connected) {
      storageState = await entry.context.storageState({ path: storageFileFor(sessionKey) });
    }

    const buf = await entry.page.screenshot({ type: 'jpeg', quality: 65 });
    res.json({
      ok: true,
      connected,
      storage_state: storageState,
      url: entry.page.url(),
      screenshot: `data:image/jpeg;base64,${buf.toString('base64')}`,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete('/session/logout/:sessionKey', authMiddleware, async (req, res) => {
  try {
    const sessionKey = sanitizeKey(req.params.sessionKey);
    const entry = activeSessions.get(sessionKey);
    if (entry) {
      await entry.context.close().catch(() => {});
      activeSessions.delete(sessionKey);
    }
    const file = storageFileFor(sessionKey);
    if (fs.existsSync(file)) fs.unlinkSync(file);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

const LOGIN_SELECTORS = {
  meta: {
    user: 'input[name="email"], #email',
    pass: 'input[name="pass"], #pass',
    submit: 'button[name="login"], #loginbutton, button[type="submit"]',
    otp: 'input[name="approvals_code"], input[name="code"], input[autocomplete="one-time-code"]',
    continueBtn: 'button[name="submit[Continue]"], button:has-text("Continue"), button:has-text("متابعة"), button:has-text("Trust")',
  },
  google: {
    user: 'input[type="email"], #identifierId',
    nextUser: '#identifierNext button, button:has-text("Next"), button:has-text("التالي")',
    pass: 'input[type="password"]',
    submit: '#passwordNext button, button[type="submit"]',
    otp: 'input[type="tel"], input[name="totpPin"]',
  },
  tiktok: {
    user: 'input[name="email"], input[type="text"]',
    pass: 'input[type="password"]',
    submit: 'button[type="submit"]',
    otp: 'input[name="code"], input[autocomplete="one-time-code"]',
  },
  snapchat: {
    user: 'input[name="accountIdentifier"], input[type="text"]',
    pass: 'input[name="password"], input[type="password"]',
    submit: 'button[type="submit"]',
    otp: 'input[name="code"], input[autocomplete="one-time-code"]',
  },
  x: {
    user: 'input[autocomplete="username"], input[name="text"]',
    nextUser: 'button:has-text("Next"), button:has-text("التالي")',
    pass: 'input[name="password"], input[type="password"]',
    submit: 'button[data-testid="LoginForm_Login_Button"], button[type="submit"]',
    otp: 'input[data-testid="ocfEnterTextTextInput"]',
  },
  pinterest: {
    user: '#email, input[type="email"]',
    pass: '#password, input[type="password"]',
    submit: 'button[type="submit"]',
    otp: 'input[name="code"], input[autocomplete="one-time-code"]',
  },
};

app.post('/session/login', authMiddleware, async (req, res) => {
  try {
    const sessionKey = sanitizeKey(req.body.session_key);
    const platform = String(req.body.platform || 'meta').toLowerCase();
    const email = String(req.body.email || '');
    const password = String(req.body.password || '');
    if (!sessionKey || !PLATFORM_URLS[platform] || !email || !password) {
      return res.status(400).json({ ok: false, error: 'Missing required credentials' });
    }

    const browser = await getBrowser();
    const stateFile = storageFileFor(sessionKey);
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      locale: req.body.locale === 'ar' ? 'ar-AE' : 'en-US',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    });
    const page = await context.newPage();
    await page.goto(PLATFORM_URLS[platform], { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});

    const sel = LOGIN_SELECTORS[platform];
    await page.waitForSelector(sel.user, { timeout: 12000 }).catch(() => {});
    if (await page.locator(sel.user).first().isVisible().catch(() => false)) {
      await page.locator(sel.user).first().fill(email);
    }

    if (sel.nextUser) {
      const nextBtn = page.locator(sel.nextUser).first();
      if (await nextBtn.isVisible().catch(() => false)) {
        await nextBtn.click();
        await page.waitForTimeout(1200);
      }
    }

    await page.waitForSelector(sel.pass, { timeout: 10000 }).catch(() => {});
    if (await page.locator(sel.pass).first().isVisible().catch(() => false)) {
      await page.locator(sel.pass).first().fill(password);
    }

    if (await page.locator(sel.submit).first().isVisible().catch(() => false)) {
      await page.locator(sel.submit).first().click();
    } else {
      await page.keyboard.press('Enter');
    }

    await page.waitForTimeout(3500);
    const cookies = await context.cookies();
    const connected = detectLoggedIn(platform, page.url(), cookies);

    if (connected) {
      const storageState = await context.storageState({ path: stateFile });
      activeSessions.set(sessionKey, { context, page, platform, connected: true, updatedAt: Date.now() });
      return res.json({ ok: true, connected: true, needs_otp: false, storage_state: storageState });
    }

    const otpVisible = await page.locator(sel.otp).first().isVisible().catch(() => false);
    const otpPrompt = otpVisible
      ? (await page.locator('h2, h1, [role="heading"]').first().innerText().catch(() => ''))
      : '';
    activeSessions.set(sessionKey, { context, page, platform, connected: false, updatedAt: Date.now() });
    return res.json({
      ok: true,
      connected: false,
      needs_otp: otpVisible,
      otp_prompt: otpPrompt ? otpPrompt.trim().slice(0, 180) : null,
      url: page.url(),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/session/otp', authMiddleware, async (req, res) => {
  try {
    const sessionKey = sanitizeKey(req.body.session_key);
    const code = String(req.body.code || '').trim();
    const entry = activeSessions.get(sessionKey);
    if (!entry) return res.status(404).json({ ok: false, error: 'Session expired' });

    const sel = LOGIN_SELECTORS[entry.platform];
    if (sel && sel.otp && await entry.page.locator(sel.otp).first().isVisible().catch(() => false)) {
      await entry.page.locator(sel.otp).first().fill(code);
      await entry.page.keyboard.press('Enter');
      await entry.page.waitForTimeout(3000);
      if (sel.continueBtn && await entry.page.locator(sel.continueBtn).first().isVisible().catch(() => false)) {
        await entry.page.locator(sel.continueBtn).first().click();
        await entry.page.waitForTimeout(2500);
      }
    }

    const cookies = await entry.context.cookies();
    const connected = detectLoggedIn(entry.platform, entry.page.url(), cookies);
    entry.connected = connected;

    let storageState = null;
    if (connected) {
      storageState = await entry.context.storageState({ path: storageFileFor(sessionKey) });
    }

    return res.json({ ok: true, connected, storage_state: storageState });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Meta Infinity Social Bridge running on port ${PORT}`);
  getBrowser().catch(() => {});
});
