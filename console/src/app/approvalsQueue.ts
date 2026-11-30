// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The project's approvals queue on /v1, read once for the whole dashboard:
// the sidebar counts it and the approvals screen lists it, so the two always
// show the same number, and a decision on the screen updates both at once.

import { createContext, useContext } from 'react';

import type { V1Api } from '../lib/v1';
import type { PayoutDetail } from '../lib/v1Schemas';
import { useAllPages, type AllPages } from './hooks';

export type ApprovalsQueue = AllPages<PayoutDetail>;

const PAGE_LIMIT = 200;
const CAP = 1_000;
const POLL_MS = 10_000;

/** Reads the queue for this project; nothing while `v1` or `projectId` is null. */
export function useApprovalsQueue(v1: V1Api | null, projectId: string | null): ApprovalsQueue {
  return useAllPages(
    v1 === null || projectId === null ? null : `v1:approvals:${projectId}`,
    (cursor) =>
      v1 === null
        ? Promise.reject(new Error('Not signed in'))
        : v1.approvals({ cursor, limit: PAGE_LIMIT }),
    { cap: CAP, pollMs: POLL_MS },
  );
}

export const ApprovalsQueueContext = createContext<ApprovalsQueue | null>(null);

/** The dashboard's queue, or null when the approvals screen is not on /v1. */
export function useSharedApprovals(): ApprovalsQueue | null {
  return useContext(ApprovalsQueueContext);
}
