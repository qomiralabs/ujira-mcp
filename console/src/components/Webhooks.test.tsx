// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The webhooks card against the fake client: an http address refused before
// it is sent, the signing secret shown once and gone when its dialog closes,
// the delivery log with its filter, replay only after a confirm and with the
// delivery's own event id, and the calm state for members who cannot manage.

import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { AppContext, type AppState } from '../app/context';
import { createFakeAuthApi } from '../lib/fakeAuth';
import { createFakeV1Api, type FakeV1Api } from '../lib/fakeV1';
import { createMockApi } from '../lib/mock';
import type { Config } from '../lib/schemas';
import type { V1Api } from '../lib/v1';
import { MOCK_WALLET, mockWallet } from '../lib/wallet';
import { choose } from '../test/controls';
import { Webhooks } from './Webhooks';

const CONFIG: Config = {
  network: 'testnet',
  networkPassphrase: 'Test SDF Network ; September 2015',
  explorerTxBase: 'https://stellar.expert/explorer/testnet/tx/',
  asset: { code: 'USDC', issuer: MOCK_WALLET, decimals: 7 },
  sdpAvailable: false,
};

async function fake(): Promise<{ v1: FakeV1Api; projectId: string }> {
  const auth = createFakeAuthApi({
    delayMs: 0,
    seed: [{ address: MOCK_WALLET, principals: [{ name: 'Acme Ltd', projects: ['Main'] }] }],
    signedInAs: MOCK_WALLET,
  });
  await auth.me();
  const [project] = await auth.projects();
  if (project === undefined) throw new Error('no project');
  auth.useProject(project.id);
  return { v1: createFakeV1Api(auth, { delayMs: 0 }), projectId: project.id };
}

function show(v1: V1Api, projectId: string, role = 'owner', notes: string[] = []) {
  const state: AppState = {
    api: createMockApi({ delayMs: 0 }),
    v1,
    v1Screens: new Set(['developers']),
    config: CONFIG,
    mock: true,
    wallet: mockWallet(MOCK_WALLET),
    setWallet: () => undefined,
    notify: (m) => notes.push(m),
  };
  return render(
    <AppContext.Provider value={state}>
      <Webhooks v1={v1} projectId={projectId} role={role} />
    </AppContext.Provider>,
  );
}

const card = () => screen.getByRole('region', { name: /^Webhooks/ });

async function addEndpoint(user: ReturnType<typeof userEvent.setup>, url: string) {
  await user.click(await within(card()).findByRole('button', { name: 'Add endpoint' }));
  const dialog = await screen.findByRole('dialog', { name: 'Add an endpoint' });
  await user.type(within(dialog).getByLabelText('Address'), url);
  await user.click(within(dialog).getByRole('button', { name: 'Add endpoint' }));
  return dialog;
}

describe('the webhooks card', () => {
  it('refuses a plain http address with a plain message, and sends nothing', async () => {
    const { v1, projectId } = await fake();
    const calls: string[] = [];
    const api: V1Api = {
      ...v1,
      createWebhookEndpoint: (input) => {
        calls.push(input.url);
        return v1.createWebhookEndpoint(input);
      },
    };
    const user = userEvent.setup();
    show(api, projectId);
    const dialog = await addEndpoint(user, 'http://example.com/hook');
    expect(await within(dialog).findByText('Use an https address.')).toBeTruthy();
    expect(calls).toEqual([]);
  });

  it('shows the signing secret once, and it is gone from the page after closing', async () => {
    const { v1, projectId } = await fake();
    const secrets: string[] = [];
    const api: V1Api = {
      ...v1,
      createWebhookEndpoint: async (input) => {
        const made = await v1.createWebhookEndpoint(input);
        secrets.push(made.secret);
        return made;
      },
    };
    const user = userEvent.setup();
    show(api, projectId);
    await addEndpoint(user, 'https://hooks.example.com/ujira');
    const reveal = await screen.findByRole('dialog', { name: 'Your signing secret' });
    const secret = secrets[0] ?? '';
    expect(secret).toMatch(/^whsec_/);
    expect(within(reveal).getByDisplayValue(secret)).toBeTruthy();
    await user.click(within(reveal).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(await within(card()).findByText('https://hooks.example.com/ujira')).toBeTruthy();
    expect(document.body.innerHTML).not.toContain(secret);
  });

  it('subscribes to the end of each payout unless told otherwise', async () => {
    const { v1, projectId } = await fake();
    const sent: (readonly string[])[] = [];
    const api: V1Api = {
      ...v1,
      createWebhookEndpoint: (input) => {
        sent.push(input.eventTypes);
        return v1.createWebhookEndpoint(input);
      },
    };
    const user = userEvent.setup();
    show(api, projectId);
    await user.click(await within(card()).findByRole('button', { name: 'Add endpoint' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add an endpoint' });
    await user.type(within(dialog).getByLabelText('Address'), 'https://hooks.example.com/a');
    const mandates = within(dialog).getByRole('group', { name: 'Mandates' });
    await user.click(within(mandates).getByLabelText('Paused'));
    await user.click(within(dialog).getByRole('button', { name: 'Add endpoint' }));
    await screen.findByRole('dialog', { name: 'Your signing secret' });
    expect(sent[0]).toEqual([
      'payout.paid',
      'payout.needs_attention',
      'payout.blocked',
      'payout.failed',
      'mandate.paused',
    ]);
  });

  it('replays a delivery only after a confirm, under the same event id', async () => {
    const { v1, projectId } = await fake();
    const made = await v1.createWebhookEndpoint({
      url: 'https://hooks.example.com/ujira',
      eventTypes: ['payout.paid'],
    });
    const deliveryId = v1.failWebhookDelivery(made.endpoint.id, 'payout.paid');
    const replays: string[] = [];
    const api: V1Api = {
      ...v1,
      replayWebhookDelivery: async (endpointId, id) => {
        replays.push(id);
        return v1.replayWebhookDelivery(endpointId, id);
      },
    };
    const user = userEvent.setup();
    const notes: string[] = [];
    show(api, projectId, 'owner', notes);
    await user.click(await within(card()).findByRole('button', { name: 'Deliveries' }));
    expect(await within(card()).findByText('Gave up')).toBeTruthy();
    expect(within(card()).getByText('3 attempts, last HTTP 503')).toBeTruthy();

    await user.click(within(card()).getByRole('button', { name: /Send again/ }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Send this delivery again?' });
    expect(replays).toEqual([]);
    await user.click(within(confirm).getByRole('button', { name: 'Send again' }));
    await waitFor(() => {
      expect(replays).toEqual([deliveryId]);
    });
    expect(notes).toContain('Sending it again, with the same event id.');
    const detail = await v1.webhookDelivery(made.endpoint.id, deliveryId);
    expect(detail.delivery.id).toBe(deliveryId);
  });

  it('filters deliveries by how they ended', async () => {
    const { v1, projectId } = await fake();
    const made = await v1.createWebhookEndpoint({
      url: 'https://hooks.example.com/ujira',
      eventTypes: ['payout.paid'],
    });
    v1.failWebhookDelivery(made.endpoint.id, 'payout.paid');
    await v1.sendWebhookTest(made.endpoint.id);
    const asked: (string | undefined)[] = [];
    const api: V1Api = {
      ...v1,
      webhookDeliveries: (endpointId, q) => {
        asked.push(q?.status);
        return v1.webhookDeliveries(endpointId, q);
      },
    };
    const user = userEvent.setup();
    show(api, projectId);
    await user.click(await within(card()).findByRole('button', { name: 'Deliveries' }));
    expect(
      (await within(card()).findAllByRole('button', { name: /Test event/ })).length,
    ).toBeGreaterThan(0);
    await choose(user, 'Show', 'Gave up after every retry');
    await waitFor(() => {
      expect(asked.at(-1)).toBe('dead_letter');
    });
    await waitFor(() => {
      expect(within(card()).queryAllByRole('button', { name: /Test event/ })).toEqual([]);
    });
  });

  it('tells members who cannot manage webhooks so, and reads nothing', async () => {
    const { v1, projectId } = await fake();
    let reads = 0;
    const api: V1Api = {
      ...v1,
      webhookEndpoints: (q) => {
        reads += 1;
        return v1.webhookEndpoints(q);
      },
    };
    show(api, projectId, 'developer');
    expect(await screen.findByText('Only owners and admins manage webhooks.')).toBeTruthy();
    expect(reads).toBe(0);
  });
});
