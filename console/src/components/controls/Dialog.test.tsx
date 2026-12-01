// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { ConfirmDialog } from '../ui';
import { Dialog } from './Dialog';

function Opener({
  dismissible = true,
  closeOnBackdrop = false,
}: {
  dismissible?: boolean;
  closeOnBackdrop?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [inner, setInner] = useState(false);
  return (
    <main>
      <button
        type="button"
        onClick={() => {
          setOpen(true);
        }}
      >
        Open
      </button>
      <Dialog
        open={open}
        labelledBy="title"
        dismissible={dismissible}
        closeOnBackdrop={closeOnBackdrop}
        onClose={() => {
          setOpen(false);
        }}
      >
        <h2 id="title">Edit the name</h2>
        <label htmlFor="name">Name</label>
        <input id="name" />
        <button
          type="button"
          onClick={() => {
            setInner(true);
          }}
        >
          More
        </button>
        <button
          type="button"
          onClick={() => {
            setOpen(false);
          }}
        >
          Done
        </button>
        <Dialog
          open={inner}
          labelledBy="inner"
          onClose={() => {
            setInner(false);
          }}
        >
          <h2 id="inner">Sure?</h2>
          <button type="button">Yes</button>
        </Dialog>
      </Dialog>
    </main>
  );
}

describe('Dialog', () => {
  it('is a labelled modal dialog, with no native dialog element', async () => {
    const user = userEvent.setup();
    render(<Opener />);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    const d = screen.getByRole('dialog', { name: 'Edit the name' });
    expect(d.getAttribute('aria-modal')).toBe('true');
    expect(document.querySelector('dialog')).toBeNull();
  });

  it('moves focus in, keeps Tab inside, and gives focus back on close', async () => {
    const user = userEvent.setup();
    render(<Opener />);
    const opener = screen.getByRole('button', { name: 'Open' });
    await user.click(opener);
    const name = screen.getByLabelText('Name');
    expect(document.activeElement).toBe(name);
    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Done' }));
    await user.tab();
    expect(document.activeElement).toBe(name);
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Done' }));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('makes the page under it inert while open, and only then', async () => {
    const user = userEvent.setup();
    const { container } = render(<Opener />);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(container.hasAttribute('inert')).toBe(true);
    expect(document.documentElement.classList.contains('modal-open')).toBe(true);
    expect(screen.getByRole('dialog').closest('[inert]')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(container.hasAttribute('inert')).toBe(false);
    expect(document.documentElement.classList.contains('modal-open')).toBe(false);
  });

  it('closes only the top dialog on Escape', async () => {
    const user = userEvent.setup();
    render(<Opener />);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    const more = screen.getByRole('button', { name: 'More' });
    await user.click(more);
    const inner = screen.getByRole('dialog', { name: 'Sure?' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Yes' }));
    // The outer dialog sits under the inner one, out of reach.
    expect(screen.getByRole('dialog', { name: 'Edit the name' }).closest('[inert]')).not.toBeNull();
    await user.keyboard('{Escape}');
    expect(inner.isConnected).toBe(false);
    expect(screen.getByRole('dialog', { name: 'Edit the name' })).toBeTruthy();
    expect(document.activeElement).toBe(more);
  });

  it('still answers Escape and Tab when focus has fallen out of it', async () => {
    const user = userEvent.setup();
    render(<Opener />);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByLabelText('Name'));
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('stays open on Escape while it is not dismissible', async () => {
    const user = userEvent.setup();
    render(<Opener dismissible={false} />);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('closes on a press on the backdrop only when asked to', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<Opener />);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    const overlay = document.querySelector('.overlay');
    if (overlay === null) throw new Error('no overlay');
    fireEvent.pointerDown(overlay);
    fireEvent.click(overlay);
    expect(screen.getByRole('dialog')).toBeTruthy();
    unmount();

    render(<Opener closeOnBackdrop />);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    const backdrop = document.querySelector('.overlay');
    if (backdrop === null) throw new Error('no overlay');
    // A press that starts inside and ends on the backdrop does not count.
    fireEvent.pointerDown(screen.getByLabelText('Name'));
    fireEvent.click(backdrop);
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.pointerDown(backdrop);
    fireEvent.click(backdrop);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('ConfirmDialog', () => {
  it('asks as an alert dialog, described by its text, and Cancel answers it', async () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    const user = userEvent.setup();
    render(
      <ConfirmDialog
        open
        title="Revoke Runner?"
        confirmLabel="Revoke"
        danger
        onConfirm={onConfirm}
        onCancel={onCancel}
      >
        <p>It stops working at once.</p>
      </ConfirmDialog>,
    );
    const d = screen.getByRole('alertdialog', { name: 'Revoke Runner?' });
    const body = document.getElementById(d.getAttribute('aria-describedby') ?? '');
    expect(body?.textContent).toBe('It stops working at once.');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Revoke' }));
    expect(onConfirm).toHaveBeenCalledOnce();
    await user.keyboard('{Escape}');
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('holds Escape while it is busy', async () => {
    const onCancel = vi.fn();
    const user = userEvent.setup();
    render(
      <ConfirmDialog
        open
        busy
        title="Revoke Runner?"
        confirmLabel="Revoke"
        onConfirm={vi.fn()}
        onCancel={onCancel}
      >
        <p>It stops working at once.</p>
      </ConfirmDialog>,
    );
    screen.getByRole('alertdialog').focus();
    await user.keyboard('{Escape}');
    expect(onCancel).not.toHaveBeenCalled();
  });
});
