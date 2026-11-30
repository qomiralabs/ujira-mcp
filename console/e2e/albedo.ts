// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// A stand in for albedo.link, so a browser flow can walk Albedo's windows
// without the network. Albedo's own library opens the window and talks to
// it as it would to albedo.link: the page says hello to its opener, takes
// the request, and answers it, or closes without an answer. A switch on the
// console's page makes window.open return nothing, as a pop-up blocker does.

import type { BrowserContext, Page } from '@playwright/test';

import { encodeAddress } from '../src/lib/strkey';

/** The account the stand in shares and signs with. */
export const ALBEDO_ACCOUNT = encodeAddress('account', new Uint8Array(32).fill(11));

export type AlbedoAnswer = 'sign' | 'close';

function page(answer: AlbedoAnswer): string {
  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>Albedo</title></head>
  <body>
    <p>Albedo</p>
    <script>
      const ACCOUNT = ${JSON.stringify(ALBEDO_ACCOUNT)};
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
            : request.intent === 'sign_message'
              ? { pubkey: ACCOUNT, signedMessage: 'ab'.repeat(64), signerAddress: ACCOUNT }
              : { signed_envelope_xdr: request.xdr, pubkey: ACCOUNT };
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

/**
 * Serves the stand in for every window Albedo opens in this context. The
 * returned function sets how the next window answers.
 */
export async function standInForAlbedo(
  context: BrowserContext,
): Promise<(answer: AlbedoAnswer) => void> {
  let answer: AlbedoAnswer = 'sign';
  await context.route('https://albedo.link/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: page(answer) }),
  );
  await context.addInitScript(() => {
    const open = window.open.bind(window);
    window.open = (...args: Parameters<typeof window.open>) =>
      document.documentElement.dataset['blockPopups'] === '1' ? null : open(...args);
  });
  return (next) => {
    answer = next;
  };
}

/** Makes window.open on the page return nothing, as a browser that blocks pop-ups does. */
export async function blockPopups(target: Page, blocked: boolean): Promise<void> {
  await target.evaluate((on) => {
    if (on) document.documentElement.dataset['blockPopups'] = '1';
    else delete document.documentElement.dataset['blockPopups'];
  }, blocked);
}
