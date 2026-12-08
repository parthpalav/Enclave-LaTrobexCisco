// Release check on the disposable full stack (scripts/release-check.sh starts it). Drills only.
import { execSync } from 'node:child_process';
import { test, expect, type Browser, type Page } from '@playwright/test';

const PASSWORD = process.env.OPERATOR_PASSWORD || 'scratch-drill-pw';
const ALL_CLEAR_MS = Number(process.env.ALL_CLEAR_SECONDS || 20) * 1000;
const TEN_MIN = 10 * 60 * 1000;

const stack = (args: string) => {
  if (!process.env.STACK_COMPOSE) throw new Error('STACK_COMPOSE is not set; run scripts/release-check.sh');
  execSync(`${process.env.STACK_COMPOSE} ${args}`, { stdio: 'inherit' });
};

/** A separate device: its own context, optionally with a wrong wall clock. */
async function device(browser: Browser, url: string, skewMs = 0): Promise<Page> {
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL, ignoreHTTPSErrors: true });
  const page = await context.newPage();
  if (skewMs) await page.clock.install({ time: Date.now() + skewMs });
  await page.goto(url);
  return page;
}

const phoneIdle = (p: Page) => expect(p.getByRole('heading', { name: 'No active alerts' })).toBeVisible();
const boardIdle = async (p: Page) => {
  await expect(p.getByText('CONNECTED', { exact: true })).toBeVisible();
  await expect(p.getByRole('alert')).toHaveCount(0);
  await expect(p.getByRole('heading', { name: 'All clear' })).toHaveCount(0);
};
const shows = (p: Page, text: string, timeout?: number) => expect(p.getByText(text).first()).toBeVisible({ timeout });

test('drill reaches drill screens only, survives a relay outage and ends on relay time', async ({ page, browser, browserName }) => {
  page.on('dialog', (d) => d.accept());

  // Sign in. A drill left by an earlier failed run is ended first, so every screen starts idle.
  await page.goto('/');
  await page.getByLabel('Your name').fill(`Release check ${browserName}`);
  await page.getByLabel('Operator password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('Server Connected')).toBeVisible();
  const end = page.getByRole('button', { name: 'End drill' });
  if (await end.count()) {
    await end.click();
    await page.waitForTimeout(ALL_CLEAR_MS + 2_000);
  }

  const ahead = await device(browser, '/display?audience=drill', TEN_MIN);
  const behind = await device(browser, '/display?audience=drill', -TEN_MIN);
  const board = await device(browser, '/billboard?audience=drill');
  const livePhone = await device(browser, '/display');
  const liveBoard = await device(browser, '/billboard');
  for (const p of [ahead, behind, livePhone]) await phoneIdle(p);
  for (const p of [board, liveBoard]) await boardIdle(p);

  const liveUntouched = async () => {
    await phoneIdle(livePhone);
    await boardIdle(liveBoard);
  };

  // Start an earthquake drill.
  await page.getByRole('button', { name: 'Raise SOS Emergency Alert' }).click();
  await page.getByLabel('Hazard').selectOption('EARTHQUAKE');
  await expect(page.getByRole('radio', { name: /Live/ })).toBeDisabled();
  await page.getByRole('button', { name: 'Start drill' }).click();

  for (const p of [ahead, behind]) await shows(p, 'Drop, cover and hold on');
  await expect(board.getByRole('alert')).toBeVisible();
  await liveUntouched();

  // Late join while the drill is active.
  const lateActive = await device(browser, '/display?audience=drill');
  await shows(lateActive, 'Drop, cover and hold on');

  // Evacuate phase reaches every drill screen.
  await page.getByRole('button', { name: 'Shaking stopped: send routes' }).click();
  for (const p of [ahead, behind, lateActive]) await shows(p, 'The shaking has stopped. Leave calmly');
  await liveUntouched();

  // Relay outage: screens say they are offline, then recover the current phase.
  stack('stop relay');
  await shows(board, 'OFFLINE · ALERTS CANNOT ARRIVE', 30_000);
  await shows(ahead, 'Connection lost', 30_000);
  await expect(page.getByText('Server Offline')).toBeVisible();
  stack('start relay');
  await expect(board.getByText('CONNECTED', { exact: true })).toBeVisible({ timeout: 90_000 });
  await expect(ahead.getByText('Connection lost')).toHaveCount(0, { timeout: 90_000 });
  await shows(ahead, 'The shaking has stopped. Leave calmly');

  // End the drill from the keyboard, once the console is back on the relay.
  await expect(page.getByText('Server Connected')).toBeVisible({ timeout: 90_000 });
  await end.focus();
  await page.keyboard.press('Enter');
  const clearedAt = Date.now();
  for (const p of [ahead, behind, board]) await expect(p.getByRole('heading', { name: 'All clear' })).toBeVisible();
  await expect(page.getByText(/Not confirmed/)).toHaveCount(0);
  await liveUntouched();

  // Late join during the all-clear sees it; after the relay's deadline every screen is idle, whatever its clock says.
  const lateClear = await device(browser, '/display?audience=drill');
  await shows(lateClear, 'The alert has ended');
  // Still showing just before the deadline: a fast or slow device clock must not end it early.
  await page.waitForTimeout(Math.max(0, clearedAt + ALL_CLEAR_MS - 4_000 - Date.now()));
  for (const p of [ahead, behind, board, lateClear]) await expect(p.getByRole('heading', { name: 'All clear' })).toBeVisible({ timeout: 1_000 });
  for (const p of [ahead, behind, lateClear]) await expect(p.getByRole('heading', { name: 'No active alerts' })).toBeVisible({ timeout: 20_000 });
  await expect(board.getByRole('heading', { name: 'All clear' })).toHaveCount(0);
  const lateIdle = await device(browser, '/display?audience=drill');
  await phoneIdle(lateIdle);
  await liveUntouched();
});

test('staff reconstruct the ended drill, acknowledge it and export it', async ({ page, browserName }) => {
  page.on('dialog', (d) => d.accept());
  await page.goto('/');
  await page.getByLabel('Your name').fill(`History check ${browserName}`);
  await page.getByLabel('Operator password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('Server Connected')).toBeVisible();

  await page.getByRole('button', { name: 'Incident history' }).click();
  const history = page.getByRole('dialog', { name: 'Incident history' });
  await history.getByRole('button', { name: /^Open EARTHQUAKE/ }).first().click();
  await expect(history.getByText(/Raised · Release check/).first()).toBeVisible();
  await expect(history.getByText(/Moved to evacuate/).first()).toBeVisible();
  await expect(history.getByText(/Cleared · Release check/).first()).toBeVisible();

  const note = `checked by ${browserName}`;
  await history.getByLabel(/Note/).fill(note);
  await history.getByRole('button', { name: /Acknowledge/ }).click();
  await expect(history.getByText(new RegExp(`Acknowledged by History check ${browserName}.*${note}`))).toBeVisible();
  await expect(history.getByText('CrowdShield does not contact anyone', { exact: false })).toBeVisible();

  const download = page.waitForEvent('download');
  await history.getByRole('button', { name: 'Export (JSON)' }).click();
  expect((await download).suggestedFilename()).toMatch(/^incident-.+\.json$/);
});
