// Captures README screenshots from the running demo stack (run after demo-flow.mjs).
// Needs: npm i --no-save playwright && npx playwright install chromium
import { readFileSync, mkdirSync } from 'node:fs';
import { chromium } from 'playwright';

const APP = process.env.APP_URL ?? 'http://localhost:3000';
const OUT = 'demo-output/screenshots';
mkdirSync(OUT, { recursive: true });
const state = JSON.parse(readFileSync('demo-output/state.json', 'utf8'));

const browser = await chromium.launch();
const viewport = { width: 1360, height: 900 };

const shop = await browser.newPage({ viewport, deviceScaleFactor: 1 });
await shop.goto(APP);
await shop.waitForSelector('.card');
await shop.screenshot({ path: `${OUT}/storefront.png` });

await shop.goto(`${APP}/success.html?session_id=${state.sessions.a.sessionId}`);
await shop.waitForSelector('#status.PAID');
await shop.screenshot({ path: `${OUT}/success.png` });

const admin = await browser.newContext({
  viewport,
  httpCredentials: {
    username: process.env.ADMIN_USER ?? 'admin',
    password: process.env.ADMIN_PASSWORD,
  },
});
const page = await admin.newPage();
await page.goto(`${APP}/admin/`);
await page.waitForSelector('#orders tr');
await page.screenshot({ path: `${OUT}/admin-orders.png`, fullPage: true });

// The out-of-order order: shows the transition trail and the refund.
const rows = page.locator('#orders tr');
const target = state.sessions.f.orderId.slice(0, 8);
await rows.filter({ hasText: target }).first().click();
await page.waitForSelector('#detail:not([hidden]) h3');
await page.locator('#detail').scrollIntoViewIfNeeded();
await page.locator('#detail').screenshot({ path: `${OUT}/admin-order-detail.png` });

await browser.close();
console.log(`screenshots written to ${OUT}`);
