// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The funding panel on a /v1 mandate in a real browser, in mock mode: the
// deposit address copies exactly and its QR code scans to the same string,
// then the owner adds funds from the wallet and the panel shows the new
// balance once the server does. With today's free network fees used up, the
// refusal says so in a sentence and points to the deposit address.
// Screenshots go to e2e/screenshots at 375, 768 and 1440 wide, in light and
// dark, and each one passes an axe scan.

import { expect, test, type Page } from '@playwright/test';

import { gridFromPath, readQr } from '../src/test/qrRead';
import { expectAccessible } from './axe';

const WIDTHS = [375, 768, 1440] as const;
const SCHEMES = ['light', 'dark'] as const;
const SHOTS = 'e2e/screenshots';

async function shot(page: Page, name: string, width: number, scheme: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: `${SHOTS}/${name}-${width}-${scheme}.png`, fullPage: true });
  await expectAccessible(page, `${name} at ${String(width)} in ${scheme}`);
}

for (const width of WIDTHS) {
  for (const scheme of SCHEMES) {
    test(`funding on /v1 at ${width} in ${scheme}`, async ({ browser }) => {
      const context = await browser.newContext({
        viewport: { width, height: width < 800 ? 812 : 900 },
        colorScheme: scheme,
        reducedMotion: 'reduce',
        permissions: ['clipboard-read', 'clipboard-write'],
      });
      const page = await context.newPage();
      const problems: string[] = [];
      page.on('console', (m) => {
        if (m.type() === 'error' || m.type() === 'warning') problems.push(m.text());
      });
      page.on('pageerror', (e) => problems.push(e.message));

      await page.goto('/app/mandates?mock=1&v1=mandates');
      await page.getByRole('button', { name: /Continue with Demo wallet/ }).click();
      await page.getByLabel('Organisation name').fill('Acme Ltd');
      await page.getByRole('button', { name: 'Create organisation' }).click();
      await page.getByRole('link', { name: /Weekly payouts/ }).click();

      const panel = page.locator('section', { has: page.getByRole('heading', { name: 'Funds' }) });
      await expect(panel.getByText('Only USDC on Stellar testnet')).toBeVisible();
      const address = (await panel.locator('.deposit-address').textContent()) ?? '';
      expect(address).toMatch(/^C[A-Z2-7]{55}$/);

      await panel.getByRole('button', { name: 'Copy address' }).click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(address);

      const qr = panel.getByRole('img', { name: 'QR code of the deposit address' });
      await expect(qr).toBeVisible();
      const side = Number.parseInt(
        ((await qr.getAttribute('viewBox')) ?? '').split(' ')[2] ?? '',
        10,
      );
      const d = (await qr.locator('path').getAttribute('d')) ?? '';
      expect(readQr(gridFromPath(d, side)).text).toBe(address);
      await shot(page, 'funding-v1', width, scheme);

      const held = panel.locator('dt', { hasText: /^Held$/ }).locator('xpath=../dd');
      await expect(held).toHaveText('1,880.00 USDC');
      await panel.getByLabel('Amount to add').fill('25');
      await panel.getByRole('button', { name: 'Add funds' }).click();
      await panel.getByRole('button', { name: 'Sign in Demo wallet' }).click();
      await expect(panel.getByText('Added 25.00 USDC to the mandate.')).toBeVisible();
      await expect(held).toHaveText('1,905.00 USDC');
      await shot(page, 'funding-v1-added', width, scheme);

      expect(problems).toEqual([]);
      await context.close();
    });

    test(`funding past the fee cap at ${width} in ${scheme}`, async ({ browser }) => {
      const context = await browser.newContext({
        viewport: { width, height: width < 800 ? 812 : 900 },
        colorScheme: scheme,
        reducedMotion: 'reduce',
      });
      const page = await context.newPage();
      const problems: string[] = [];
      page.on('console', (m) => {
        if (m.type() === 'error' || m.type() === 'warning') problems.push(m.text());
      });
      page.on('pageerror', (e) => problems.push(e.message));

      await page.goto('/app/mandates?mock=1&v1=mandates&feecap=principal');
      await page.getByRole('button', { name: /Continue with Demo wallet/ }).click();
      await page.getByLabel('Organisation name').fill('Acme Ltd');
      await page.getByRole('button', { name: 'Create organisation' }).click();
      await page.getByRole('link', { name: /Weekly payouts/ }).click();

      const panel = page.locator('section', { has: page.getByRole('heading', { name: 'Funds' }) });
      const held = panel.locator('dt', { hasText: /^Held$/ }).locator('xpath=../dd');
      await expect(held).toHaveText('1,880.00 USDC');
      await panel.getByLabel('Amount to add').fill('25');
      await panel.getByRole('button', { name: 'Add funds' }).click();
      await panel.getByRole('button', { name: 'Sign in Demo wallet' }).click();
      await expect(panel.getByRole('alert')).toContainText(
        "Your organisation's free network fees are used up until midnight UTC.",
      );
      await expect(
        panel.getByText(
          'You can still send USDC to the address below from any wallet, which pays its own network fee.',
        ),
      ).toBeVisible();
      // Nothing moved.
      await expect(held).toHaveText('1,880.00 USDC');
      await shot(page, 'funding-v1-fee-cap', width, scheme);

      expect(problems).toEqual([]);
      await context.close();
    });
  }
}
