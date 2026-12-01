// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { screen, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';

/** Opens the select named `label` and picks the option named `option`, as a person would. */
export async function choose(
  user: UserEvent,
  label: string,
  option: string,
  scope?: HTMLElement,
): Promise<void> {
  const box = (scope === undefined ? screen : within(scope)).getByRole('combobox', { name: label });
  await user.click(box);
  await user.click(await screen.findByRole('option', { name: option }));
}
