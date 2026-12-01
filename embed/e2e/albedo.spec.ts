// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Albedo in a real browser, against a stand in for albedo.link: connect,
// save, then the proof. A blocked window and a window closed without an
// answer each end in plain words on the same step, and the same button
// tries again. Each of those states passes axe and is photographed at the
// three review widths in light and dark, into test-results/albedo.

import AxeBuilder from '@axe-core/playwright';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import { fill } from '../src/i18n/catalogue.js';
import { en } from '../src/i18n/en.js';
import { alert, heading, primary, start, WALLET, WIDGET } from './steps.ts';

type Answer = 'sign' | 'close';

/** albedo.link as the widget's Albedo library sees it: hello, then the answer or a closed window. */
function albedoPage(answer: Answer): string {
  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>Albedo</title></head>
  <body>
    <script>
      const ACCOUNT = ${JSON.stringify(WALLET)};
      const ANSWER = ${JSON.stringify(answer)};
      window.addEventListener('message', (event) => {
        const request = event.data;
        if (!request || !request.intent) return;
        if (ANSWER === 'close') {
          window.close();
          return;
        }
        const result =
          request.intent === 'public_key'
            ? { pubkey: ACCOUNT, signed_message: '', signature: '' }
            : { pubkey: ACCOUNT, signedMessage: 'ab'.repeat(64), signerAddress: ACCOUNT };
        event.source.postMessage(
          { albedoIntentResult: Object.assign({ __reqid: request.__reqid }, result) },
          '*',
        );
      });
      window.opener.postMessage({ albedo: { protocol: 3 } }, '*');
    </script>
  </body>
</html>`;
}

async function standInForAlbedo(context: BrowserContext): Promise<(answer: Answer) => void> {
  let answer: Answer = 'sign';
  await context.route('https://albedo.link/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: albedoPage(answer) }),
  );
  // A switch that makes window.open return nothing, as a pop-up blocker does.
  await context.addInitScript(() => {
    const open = window.open.bind(window);
    window.open = (...args: Parameters<typeof window.open>) =>
      document.documentElement.dataset['blockPopups'] === '1' ? null : open(...args);
  });
  return (next) => {
    answer = next;
  };
}

async function blockPopups(page: Page, blocked: boolean): Promise<void> {
  await page.evaluate((on) => {
    if (on) document.documentElement.dataset['blockPopups'] = '1';
    else delete document.documentElement.dataset['blockPopups'];
  }, blocked);
}

async function violations(page: Page): Promise<string[]> {
  const result = await new AxeBuilder({ page })
    .include(WIDGET)
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  return result.violations.map(
    (v) => `${v.id}: ${v.nodes.map((node) => node.target.join(' ')).join(', ')}`,
  );
}

async function photograph(page: Page, name: string): Promise<void> {
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `test-results/albedo/${name}.png`, fullPage: true });
}

for (const width of [375, 768, 1440]) {
  for (const mode of ['light', 'dark'] as const) {
    test(`Albedo's window, blocked then closed then signed, at ${String(width)} in ${mode}`, async ({
      browser,
    }) => {
      const context = await browser.newContext({ reducedMotion: 'reduce' });
      const answer = await standInForAlbedo(context);
      const page = await context.newPage();
      await start(page, { mode, width });
      const site = new URL(page.url()).host;

      await page.getByRole('radio', { name: en['wallet.albedo.name'] }).check();
      await primary(page).click();
      await expect(heading(page)).toHaveText(en['connect.albedo.heading']);

      // The address window, blocked: the person can still go back to another wallet.
      await blockPopups(page, true);
      await primary(page).click();
      await expect(alert(page)).toHaveText(fill(en['connect.albedo.blocked'], { site }));
      expect(await violations(page), 'connect blocked').toEqual([]);
      await photograph(page, `albedo-connect-blocked-${String(width)}-${mode}`);

      await blockPopups(page, false);
      await primary(page).click();
      await expect(heading(page)).toHaveText(en['prove.heading']);
      await expect(primary(page)).toHaveText(en['prove.albedo.action']);

      await blockPopups(page, true);
      await primary(page).click();
      await expect(alert(page)).toHaveText(fill(en['prove.albedo.blocked'], { site }));
      await expect(primary(page)).toBeEnabled();
      expect(await violations(page), 'blocked').toEqual([]);
      await photograph(page, `albedo-prove-blocked-${String(width)}-${mode}`);

      await blockPopups(page, false);
      answer('close');
      const opening = context.waitForEvent('page');
      await primary(page).click();
      // The window opens from the press, then closes as soon as it is asked;
      // the words follow within a few seconds of it closing.
      await opening;
      await expect(alert(page)).toHaveText(fill(en['prove.albedo.closed'], { site }), {
        timeout: 10_000,
      });
      expect(await violations(page), 'closed').toEqual([]);
      await photograph(page, `albedo-prove-closed-${String(width)}-${mode}`);

      answer('sign');
      await primary(page).click();
      await expect(heading(page)).toHaveText(en['done.heading']);
      await context.close();
    });
  }
}
