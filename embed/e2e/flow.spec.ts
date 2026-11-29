// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The whole flow in a browser, through the real HTTP client against routes
// that answer as the live ones do: a plain page with one script tag and
// <ujira-onboarding token=...>, and the example page a platform copies.

import { expect, test } from '@playwright/test';

import { FAKE_EXCHANGE, FAKE_REQUEST_ID } from '../src/api/fake.js';
import { en } from '../src/i18n/en.js';
import {
  alert,
  heading,
  open,
  primary,
  reference,
  start,
  typeAddress,
  WALLET,
  WIDGET,
} from './steps.ts';

const REFERENCE = FAKE_REQUEST_ID;

test('renders from a token on a plain page, in light mode, with the UJIRA footer', async ({
  page,
}) => {
  await start(page);
  await expect(page.locator(`${WIDGET} .progress`)).toHaveText('Step 1 of 3');
  await expect(page.locator(`${WIDGET} .footer`)).toHaveText('Payouts by UJIRA');
  const surface = await page
    .locator(`${WIDGET} .widget`)
    .evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(surface).toBe('rgb(255, 255, 255)');
});

test('another wallet: paste the address, sign by hand, done', async ({ page }) => {
  await start(page);
  await typeAddress(page);
  await expect(page.locator(`${WIDGET} .sign-text`)).toContainText('confirm your payout address');
  await page.getByLabel(en['prove.signature.label']).fill('c2lnbmVk');
  await primary(page).click();
  await expect(heading(page)).toHaveText(en['done.heading']);
  const completed = await page.evaluate(
    () => (window as unknown as { completed: unknown[] }).completed,
  );
  // The test server keeps one fake per token across tests, so only the shape of the id is fixed.
  expect(completed).toEqual([
    {
      wallet: 'other',
      destination: WALLET,
      methodId: expect.stringMatching(/^method-\d{4}$/),
    },
  ]);
});

test('a page wallet signs the proof in one press', async ({ page }) => {
  await start(page, { wallet: true });
  await typeAddress(page);
  await expect(primary(page)).toHaveText(en['prove.action']);
  await primary(page).click();
  await expect(heading(page)).toHaveText(en['done.heading']);
});

test('Freighter not installed is said in plain words', async ({ page }) => {
  await start(page);
  await page.getByRole('radio', { name: en['wallet.freighter.name'] }).check();
  await primary(page).click();
  await expect(heading(page)).toHaveText(en['connect.heading']);
  await primary(page).click();
  await expect(alert(page)).toHaveText(en['connect.missing']);
});

test('a wallet that cannot receive yet is told what to do', async ({ page }) => {
  await start(page, { token: 'ujes_test_no-trustline' });
  await typeAddress(page);
  await page.getByLabel(en['prove.signature.label']).fill('c2lnbmVk');
  await primary(page).click();
  await expect(alert(page)).toHaveText(en['receive.noTrustline']);
});

test('a refused or missing token stops with a message, not a broken form', async ({ page }) => {
  await open(page, { token: 'ujes_live_unknown' });
  await expect(alert(page)).toHaveText(en['widget.expired']);
  await expect(reference(page)).toHaveText(REFERENCE);
  await open(page, { token: '' });
  await expect(alert(page)).toHaveText(en['widget.notReady']);
  await open(page, { token: 'ujes_test_closed' });
  await expect(alert(page)).toHaveText(en['widget.closed']);
});

test('a refused address says why in plain words, with the reference to quote', async ({ page }) => {
  await start(page);
  await page.getByRole('radio', { name: en['wallet.other.name'] }).check();
  await primary(page).click();
  await page.getByLabel(en['destination.wallet.label']).fill(FAKE_EXCHANGE);
  await primary(page).click();
  await expect(alert(page)).toHaveText(en['destination.needsMemo']);
  await expect(reference(page)).toHaveText(REFERENCE);
  await expect(heading(page)).toHaveText(en['destination.wallet.heading']);
});

test('when no message to sign can be had yet, the address is saved and a retry is offered', async ({
  page,
}) => {
  await start(page, { token: 'ujes_test_limited' });
  await page.getByRole('radio', { name: en['wallet.other.name'] }).check();
  await primary(page).click();
  await page.getByLabel(en['destination.wallet.label']).fill(WALLET);
  await primary(page).click();
  await expect(heading(page)).toHaveText(en['prove.heading']);
  await expect(alert(page)).toHaveText(en['prove.unavailable']);
  await expect(reference(page)).toHaveText(REFERENCE);
  await expect(primary(page)).toHaveText(en['widget.retry']);
});

test('the example page runs the widget from a token in its fragment', async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 900 });
  await page.goto('/embed/v1/example.html');
  await expect(alert(page)).toHaveText(en['widget.notReady']);
  await page.goto('/embed/v1/example.html#token=ujes_test_wallet');
  await page.reload();
  await expect(heading(page)).toHaveText(en['wallet.heading']);
});
