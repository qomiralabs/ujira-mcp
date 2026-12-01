// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Sign in with Albedo in a real browser, against a stand in for albedo.link.
// The signature window opens only from the "Sign with Albedo" click, never
// on its own after the message arrives. A blocked window and a window closed
// without an answer each end in plain words and Try again, and Try again
// opens the window from that click. Each state is photographed at the three
// widths in light and dark, and passes an axe scan.

import { expect, test, type Page } from '@playwright/test';

import { expectAccessible } from './axe';
import { blockPopups, standInForAlbedo } from './albedo';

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
    test(`sign in with Albedo at ${width} in ${scheme}`, async ({ browser }) => {
      const context = await browser.newContext({
        viewport: { width, height: width < 800 ? 812 : 900 },
        colorScheme: scheme,
        reducedMotion: 'reduce',
      });
      const answer = await standInForAlbedo(context);
      const page = await context.newPage();
      const problems: string[] = [];
      page.on('console', (m) => {
        if (m.type() === 'error' || m.type() === 'warning') problems.push(m.text());
      });
      page.on('pageerror', (e) => problems.push(e.message));
      await page.goto('/app/?mock=1');
      const host = new URL(page.url()).host;
      await page.getByRole('button', { name: /Continue with Albedo/ }).click();

      // Connected, the message is ready, and no second window has opened by itself.
      const sign = page.getByRole('button', { name: 'Sign with Albedo' });
      await expect(sign).toBeVisible();
      await expect(sign).toBeFocused();
      await expect(
        page.getByText('Albedo opens in a new window. Check the message there and sign it.'),
      ).toBeVisible();
      expect(context.pages()).toHaveLength(1);
      await shot(page, 'albedo-ready', width, scheme);

      // The browser blocks the window.
      await blockPopups(page, true);
      await sign.click();
      await expect(
        page.getByText(
          `Your browser blocked the Albedo window. Allow pop-ups for ${host}, then try again, or continue with Freighter.`,
        ),
      ).toBeVisible();
      await expect(page.getByText('(stopped)')).toBeAttached();
      await shot(page, 'albedo-blocked', width, scheme);

      // Pop-ups allowed, and the person closes the window without signing.
      await blockPopups(page, false);
      answer('close');
      const opening = context.waitForEvent('page');
      await page.getByRole('button', { name: 'Try again' }).click();
      // The window opens from the click, then closes as soon as it is asked;
      // the words follow within a few seconds of it closing.
      await opening;
      await expect(
        page.getByText(
          `The Albedo window closed before it finished. Try again, or continue with Freighter. If it keeps closing, allow pop-ups for ${host}.`,
        ),
      ).toBeVisible({ timeout: 10_000 });
      await shot(page, 'albedo-closed', width, scheme);

      // Try again opens it straight from the click, and this time it signs.
      answer('sign');
      await page.getByRole('button', { name: 'Try again' }).click();
      await expect(
        page.getByRole('heading', { level: 1, name: 'Name your organisation' }),
      ).toBeVisible();

      expect(problems).toEqual([]);
      await context.close();
    });
  }
}
