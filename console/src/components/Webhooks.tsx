// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The webhooks card on Developers: the project's endpoints, adding one, its
// signing secret shown once, turning it off, rotating the secret, deleting it,
// and each endpoint's delivery log with replay. A secret lives only in the
// dialog that shows it and is gone once that dialog closes. An endpoint
// changes on screen only once the server has answered.

import { useId, useState, type ReactNode } from 'react';

import { useApp } from '../app/context';
import { useAction, useResource } from '../app/hooks';
import { canManageKeys } from '../lib/apiKeys';
import type { V1Api } from '../lib/v1';
import type { WebhookDelivery, WebhookEndpoint } from '../lib/v1Schemas';
import {
  DEFAULT_WEBHOOK_EVENTS,
  DELIVERY_FILTERS,
  WEBHOOK_EVENT_AREAS,
  WEBHOOK_LIMIT,
  canReplay,
  checkWebhookUrl,
  deliveryState,
  eventLabel,
} from '../lib/webhooks';
import { Dialog } from './controls/Dialog';
import { Menu } from './controls/Menu';
import { Select } from './controls/Select';
import { Icon } from './icons';
import {
  ConfirmDialog,
  CopyButton,
  Empty,
  ErrorNotice,
  Field,
  Notice,
  Skeleton,
  Spinner,
  StatusPill,
  Tip,
} from './ui';

const DELIVERY_PAGE = 20;

function timeOf(iso: string | null): string {
  if (iso === null) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function Modal({
  title,
  busy,
  onClose,
  children,
}: {
  title: string;
  busy: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const titleId = useId();
  return (
    <Dialog
      open
      className="dialog dialog-wide"
      labelledBy={titleId}
      dismissible={!busy}
      onClose={onClose}
    >
      <h2 id={titleId}>{title}</h2>
      {children}
    </Dialog>
  );
}

/** The signing secret, once. Nothing keeps it after this unmounts. */
function SecretReveal({ secret, onDone }: { secret: string; onDone: () => void }) {
  const inputId = useId();
  return (
    <>
      <div className="dialog-body">
        <p>
          <strong>Copy it now. You won&rsquo;t see it again.</strong>
        </p>
        <div className="copy-row">
          <label className="sr-only" htmlFor={inputId}>
            Signing secret
          </label>
          <input
            id={inputId}
            className="mono"
            readOnly
            value={secret}
            autoComplete="off"
            spellCheck={false}
            onFocus={(e) => {
              e.target.select();
            }}
          />
          <CopyButton text={secret} label="Copy secret" />
        </div>
        <p className="muted small">
          Your server uses it to check that each delivery came from UJIRA. Keep it in a secret
          store.
        </p>
      </div>
      <div className="actions">
        <button type="button" className="btn btn-primary" onClick={onDone}>
          Done
        </button>
      </div>
    </>
  );
}

function EventPicker({
  selected,
  onChange,
  disabled,
  error,
}: {
  selected: ReadonlySet<string>;
  onChange: (next: ReadonlySet<string>) => void;
  disabled: boolean;
  error: string | undefined;
}) {
  const id = useId();
  const errorId = `${id}-error`;
  return (
    <fieldset className="scopes" aria-describedby={error === undefined ? undefined : errorId}>
      <legend>Events to send</legend>
      <div className="scope-list">
        {WEBHOOK_EVENT_AREAS.map((a) => (
          <div key={a.area} role="group" aria-labelledby={`${id}-${a.area}`}>
            <span className="hook-area">
              <span id={`${id}-${a.area}`} className="scope-area">
                {a.area}
              </span>
              <span className="muted small">{a.about}</span>
            </span>
            <span className="scope-checks">
              {a.events.map((e) => (
                <label key={e.type} className="scope-check">
                  <input
                    type="checkbox"
                    checked={selected.has(e.type)}
                    disabled={disabled}
                    onChange={(ev) => {
                      const next = new Set(selected);
                      if (ev.target.checked) next.add(e.type);
                      else next.delete(e.type);
                      onChange(next);
                    }}
                  />
                  {e.label}
                </label>
              ))}
            </span>
          </div>
        ))}
      </div>
      {error === undefined ? null : (
        <p className="error-text" id={errorId}>
          {error}
        </p>
      )}
    </fieldset>
  );
}

function chosenTypes(selected: ReadonlySet<string>): string[] {
  return WEBHOOK_EVENT_AREAS.flatMap((a) => a.events.map((e) => e.type)).filter((t) =>
    selected.has(t),
  );
}

function AddEndpoint({
  v1,
  onAdded,
  onClose,
}: {
  v1: V1Api;
  onAdded: () => void;
  onClose: () => void;
}) {
  const [url, setUrl] = useState('');
  const [events, setEvents] = useState<ReadonlySet<string>>(new Set(DEFAULT_WEBHOOK_EVENTS));
  const [errors, setErrors] = useState<{ url?: string; events?: string }>({});
  const [secret, setSecret] = useState<string | null>(null);
  const add = useAction(async (input: { url: string; eventTypes: string[] }) => {
    const made = await v1.createWebhookEndpoint(input);
    setSecret(made.secret);
    onAdded();
  });

  if (secret !== null) {
    return (
      <Modal title="Your signing secret" busy={false} onClose={onClose}>
        <SecretReveal secret={secret} onDone={onClose} />
      </Modal>
    );
  }

  return (
    <Modal title="Add an endpoint" busy={add.busy} onClose={onClose}>
      <form
        className="form dialog-body"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          const checked = checkWebhookUrl(url);
          const types = chosenTypes(events);
          const next = {
            ...('error' in checked ? { url: checked.error } : {}),
            ...(types.length === 0 ? { events: 'Choose at least one.' } : {}),
          };
          setErrors(next);
          if ('error' in checked || types.length === 0) return;
          void add.run({ url: checked.url, eventTypes: types });
        }}
      >
        <Field
          label="Address"
          value={url}
          onChange={setUrl}
          error={errors.url}
          mono
          placeholder="https://example.com/ujira/webhooks"
          help="Your server, over https. UJIRA posts each event here."
        />
        <EventPicker
          selected={events}
          onChange={setEvents}
          disabled={add.busy}
          error={errors.events}
        />
        {add.error === null ? null : <ErrorNotice error={add.error} />}
        <div className="actions dialog-actions">
          <button type="button" className="btn" onClick={onClose} disabled={add.busy}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={add.busy}>
            {add.busy ? <Spinner /> : null}
            Add endpoint
          </button>
        </div>
      </form>
    </Modal>
  );
}

function RotatedSecret({
  v1,
  endpoint,
  onRotated,
  onClose,
}: {
  v1: V1Api;
  endpoint: WebhookEndpoint;
  onRotated: () => void;
  onClose: () => void;
}) {
  const [secret, setSecret] = useState<string | null>(null);
  const rotate = useAction(async () => {
    const made = await v1.rotateWebhookSecret(endpoint.id);
    setSecret(made.secret);
    onRotated();
  });
  if (secret !== null) {
    return (
      <Modal title="Your new signing secret" busy={false} onClose={onClose}>
        <SecretReveal secret={secret} onDone={onClose} />
      </Modal>
    );
  }
  return (
    <ConfirmDialog
      open
      title="Make a new signing secret?"
      confirmLabel="Make a new secret"
      busy={rotate.busy}
      onCancel={onClose}
      onConfirm={() => {
        void rotate.run();
      }}
    >
      <p>
        Deliveries are signed with both the old and the new secret for 24 hours, so you can switch
        your server over without missing one.
      </p>
      {rotate.error === null ? null : <ErrorNotice error={rotate.error} />}
    </ConfirmDialog>
  );
}

function Attempts({
  v1,
  endpointId,
  delivery,
}: {
  v1: V1Api;
  endpointId: string;
  delivery: WebhookDelivery;
}) {
  const detail = useResource(
    `v1:webhook-delivery:${delivery.id}:${String(delivery.attempts)}`,
    () => v1.webhookDelivery(endpointId, delivery.id),
  );
  if (detail.loading) return <Skeleton lines={2} label="Loading attempts" />;
  if (detail.data === undefined) {
    return <ErrorNotice error={detail.error ?? 'Not loaded.'} onRetry={detail.reload} />;
  }
  if (detail.data.attempts.length === 0) {
    return <p className="muted small">Not sent yet. It goes out within about a minute.</p>;
  }
  return (
    <ol className="hook-attempts" aria-label="Attempts">
      {detail.data.attempts.map((a) => (
        <li key={a.attempt}>
          <span className="mono">#{a.attempt}</span>
          <span>{timeOf(a.createdAt)}</span>
          <span className="mono">
            {a.responseStatus === null
              ? (a.errorCode ?? 'No answer')
              : `HTTP ${String(a.responseStatus)}`}
          </span>
          <span className="muted">{a.durationMs === null ? '' : `${String(a.durationMs)} ms`}</span>
        </li>
      ))}
    </ol>
  );
}

function DeliveryRow({
  v1,
  endpoint,
  delivery,
  onReplay,
}: {
  v1: V1Api;
  endpoint: WebhookEndpoint;
  delivery: WebhookDelivery;
  onReplay: (d: WebhookDelivery) => void;
}) {
  const [open, setOpen] = useState(false);
  const state = deliveryState(delivery.status);
  const label = eventLabel(delivery.eventType);
  return (
    <li className="hook-delivery">
      <div className="hook-delivery-row">
        <button
          type="button"
          className="btn btn-small btn-ghost hook-toggle"
          aria-expanded={open}
          onClick={() => {
            setOpen((x) => !x);
          }}
        >
          <Icon name="chevron" size={16} />
          <span className="sr-only">{open ? 'Hide' : 'Show'} attempts for </span>
          {label}
        </button>
        <span className="muted small">{timeOf(delivery.createdAt)}</span>
        <StatusPill tone={state.tone}>{state.label}</StatusPill>
        <span className="muted small">
          {delivery.attempts === 1 ? '1 attempt' : `${String(delivery.attempts)} attempts`}
          {delivery.lastResponseStatus === null
            ? ''
            : `, last HTTP ${String(delivery.lastResponseStatus)}`}
        </span>
        <span className="key-action">
          {canReplay(delivery.status) ? (
            <button
              type="button"
              className="btn btn-small"
              disabled={endpoint.status !== 'enabled'}
              onClick={() => {
                onReplay(delivery);
              }}
            >
              Send again<span className="sr-only"> {label}</span>
            </button>
          ) : null}
        </span>
      </div>
      {open ? (
        <div className="hook-delivery-detail">
          <p className="muted small">
            Event <span className="mono">{delivery.eventId}</span>
          </p>
          <Attempts v1={v1} endpointId={endpoint.id} delivery={delivery} />
        </div>
      ) : null}
    </li>
  );
}

function Deliveries({ v1, endpoint }: { v1: V1Api; endpoint: WebhookEndpoint }) {
  const { notify } = useApp();
  const [status, setStatus] = useState('');
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [replaying, setReplaying] = useState<WebhookDelivery | null>(null);
  const list = useResource(`v1:webhook-deliveries:${endpoint.id}:${status}:${cursor ?? ''}`, () =>
    v1.webhookDeliveries(endpoint.id, {
      limit: DELIVERY_PAGE,
      ...(status === '' ? {} : { status }),
      ...(cursor === undefined ? {} : { cursor }),
    }),
  );
  const replay = useAction(async (d: WebhookDelivery) => {
    await v1.replayWebhookDelivery(endpoint.id, d.id);
    setReplaying(null);
    notify('Sending it again, with the same event id.');
    list.reload();
  });

  return (
    <div className="hook-deliveries">
      <div className="hook-deliveries-head">
        <h4>Deliveries</h4>
        <div className="field hook-filter">
          <Select
            label="Show"
            hideLabel
            value={status}
            options={DELIVERY_FILTERS}
            onChange={(v) => {
              setCursor(undefined);
              setStatus(v);
            }}
          />
        </div>
      </div>
      {list.loading ? (
        <Skeleton lines={3} label="Loading deliveries" />
      ) : list.data === undefined ? (
        <ErrorNotice
          error={list.error ?? 'Not loaded.'}
          onRetry={list.reload}
          requestId={list.errorRequestId}
        />
      ) : list.data.items.length === 0 ? (
        <p className="muted small">
          {status === '' ? 'Nothing sent yet. Send a test event to try it.' : 'None of these.'}
        </p>
      ) : (
        <ul className="hook-delivery-list">
          {list.data.items.map((d) => (
            <DeliveryRow
              key={d.id}
              v1={v1}
              endpoint={endpoint}
              delivery={d}
              onReplay={(x) => {
                replay.clear();
                setReplaying(x);
              }}
            />
          ))}
        </ul>
      )}
      {list.data?.nextCursor == null ? null : (
        <button
          type="button"
          className="btn btn-small"
          onClick={() => {
            setCursor(list.data?.nextCursor ?? undefined);
          }}
        >
          Older deliveries
        </button>
      )}
      <ConfirmDialog
        open={replaying !== null}
        title="Send this delivery again?"
        confirmLabel="Send again"
        busy={replay.busy}
        onCancel={() => {
          setReplaying(null);
        }}
        onConfirm={() => {
          if (replaying !== null) void replay.run(replaying);
        }}
      >
        <p>
          It goes out with the same event id, so a server that already handled it can tell and skip
          it.
        </p>
        {replay.error === null ? null : <ErrorNotice error={replay.error} />}
      </ConfirmDialog>
    </div>
  );
}

function EndpointRow({
  v1,
  endpoint,
  onChanged,
  onRotate,
  onDelete,
}: {
  v1: V1Api;
  endpoint: WebhookEndpoint;
  onChanged: () => void;
  onRotate: (e: WebhookEndpoint) => void;
  onDelete: (e: WebhookEndpoint) => void;
}) {
  const { notify } = useApp();
  const [showing, setShowing] = useState(false);
  const enabled = endpoint.status === 'enabled';
  const toggle = useAction(async () => {
    await v1.updateWebhookEndpoint(endpoint.id, { status: enabled ? 'disabled' : 'enabled' });
    notify(enabled ? 'Endpoint turned off.' : 'Endpoint turned on.');
    onChanged();
  });
  const test = useAction(async () => {
    await v1.sendWebhookTest(endpoint.id);
    notify('Test event on its way.');
    setShowing(true);
    onChanged();
  });
  const error = toggle.error ?? test.error;
  return (
    <li className={`hook-row${enabled ? '' : ' key-off'}`}>
      <div className="hook-row-main">
        <span className="key-icon" aria-hidden="true">
          <Icon name="activity" size={18} />
        </span>
        <span className="key-main">
          <span className="key-name">
            <strong className="mono hook-url">{endpoint.url}</strong>
            {enabled ? null : <StatusPill tone="neutral">Off</StatusPill>}
          </span>
          <span className="muted small">
            {endpoint.eventTypes.length === 1
              ? eventLabel(endpoint.eventTypes[0] ?? '')
              : `${String(endpoint.eventTypes.length)} events`}
            {endpoint.previousSecretExpiresAt === null
              ? ''
              : `. Old secret also signs until ${timeOf(endpoint.previousSecretExpiresAt)}`}
          </span>
        </span>
        <button
          type="button"
          className="btn btn-small"
          aria-expanded={showing}
          onClick={() => {
            setShowing((x) => !x);
          }}
        >
          {showing ? 'Hide deliveries' : 'Deliveries'}
        </button>
        <Menu
          label={`Actions for ${endpoint.url}`}
          buttonClassName="btn btn-small btn-ghost"
          button={
            <>
              <Icon name="more" size={16} />
              <span className="sr-only">More</span>
            </>
          }
          items={[
            {
              id: 'test',
              label: 'Send test event',
              hint: 'A webhook.test event, signed like any other',
              disabled: !enabled || test.busy,
              onSelect: () => {
                void test.run();
              },
            },
            {
              id: 'toggle',
              label: enabled ? 'Turn off' : 'Turn on',
              hint: enabled ? 'Stops sending until you turn it on' : 'Sends new events again',
              disabled: toggle.busy,
              onSelect: () => {
                void toggle.run();
              },
            },
            {
              id: 'rotate',
              label: 'New signing secret',
              hint: 'The old one keeps working for 24 hours',
              onSelect: () => {
                onRotate(endpoint);
              },
            },
            {
              id: 'delete',
              label: 'Delete',
              hint: 'Stops it for good',
              onSelect: () => {
                onDelete(endpoint);
              },
            },
          ]}
        />
      </div>
      {error === null ? null : <ErrorNotice error={error} />}
      {showing ? <Deliveries v1={v1} endpoint={endpoint} /> : null}
    </li>
  );
}

/** The open project's webhook endpoints. Only people who manage keys see them. */
export function Webhooks({ v1, projectId, role }: { v1: V1Api; projectId: string; role: string }) {
  const { notify } = useApp();
  const allowed = canManageKeys(role);
  const list = useResource(allowed ? `v1:webhooks:${projectId}` : null, () =>
    v1.webhookEndpoints({ limit: 100 }),
  );
  const [adding, setAdding] = useState(false);
  const [rotating, setRotating] = useState<WebhookEndpoint | null>(null);
  const [deleting, setDeleting] = useState<WebhookEndpoint | null>(null);
  const remove = useAction(async (e: WebhookEndpoint) => {
    await v1.deleteWebhookEndpoint(e.id);
    setDeleting(null);
    notify('Endpoint deleted.');
    list.reload();
  });

  if (!allowed) {
    return (
      <section className="card" aria-labelledby="hooks-title">
        <h2 id="hooks-title" className="card-title">
          Webhooks
        </h2>
        <p className="muted keys-locked">
          <Icon name="lock" size={16} />
          Only owners and admins manage webhooks.
        </p>
      </section>
    );
  }

  const endpoints = list.data?.items ?? [];
  const full = endpoints.length >= WEBHOOK_LIMIT;
  return (
    <section className="card" aria-labelledby="hooks-title">
      <div className="card-head">
        <h2 id="hooks-title" className="card-title">
          Webhooks
          {list.data === undefined ? null : (
            <span className="title-count">
              {endpoints.length} of {WEBHOOK_LIMIT}
            </span>
          )}
        </h2>
        <span className="hook-head-actions">
          <Tip
            label="About webhooks"
            text="UJIRA posts an event to your server when a payout or a mandate changes. Each one is signed, retried until your server answers 2xx, and kept in the log below."
          />
          <button
            type="button"
            className="btn btn-small"
            disabled={list.data === undefined || full}
            onClick={() => {
              setAdding(true);
            }}
          >
            <Icon name="plus" size={16} />
            Add endpoint
          </button>
        </span>
      </div>
      {list.error !== null && list.data !== undefined ? (
        <Notice tone="waiting">
          <p>Could not refresh: {list.error} Showing the last known state.</p>
        </Notice>
      ) : null}
      {list.loading ? (
        <Skeleton lines={2} label="Loading webhook endpoints" />
      ) : list.data === undefined ? (
        <ErrorNotice
          error={list.error ?? 'Not loaded.'}
          onRetry={list.reload}
          requestId={list.errorRequestId}
        />
      ) : endpoints.length === 0 ? (
        <Empty text="No endpoints yet. Add one to hear about payouts as they move." />
      ) : (
        <ul className="hook-list">
          {endpoints.map((e) => (
            <EndpointRow
              key={e.id}
              v1={v1}
              endpoint={e}
              onChanged={list.reload}
              onRotate={setRotating}
              onDelete={(x) => {
                remove.clear();
                setDeleting(x);
              }}
            />
          ))}
        </ul>
      )}
      {full ? <p className="muted small">Delete an endpoint to add another.</p> : null}
      {adding ? (
        <AddEndpoint
          v1={v1}
          onAdded={list.reload}
          onClose={() => {
            setAdding(false);
          }}
        />
      ) : null}
      {rotating === null ? null : (
        <RotatedSecret
          v1={v1}
          endpoint={rotating}
          onRotated={list.reload}
          onClose={() => {
            setRotating(null);
          }}
        />
      )}
      <ConfirmDialog
        open={deleting !== null}
        title="Delete this endpoint?"
        confirmLabel="Delete endpoint"
        danger
        busy={remove.busy}
        onCancel={() => {
          setDeleting(null);
        }}
        onConfirm={() => {
          if (deleting !== null) void remove.run(deleting);
        }}
      >
        <p>
          Nothing more is sent to <span className="mono">{deleting?.url ?? ''}</span>, and anything
          still waiting is called off. This cannot be undone.
        </p>
        {remove.error === null ? null : <ErrorNotice error={remove.error} />}
      </ConfirmDialog>
    </section>
  );
}
