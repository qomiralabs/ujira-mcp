// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The Self alerts as log lines, which the log drain turns into alerts. The
// principal's own record of a duplicate person is the audit entry written
// with the result; the line here is for operations. Ids only, never who the
// person is.

import type { SelfAlerts } from './ports.js';

export function loggedSelfAlerts(log: (line: string) => void): SelfAlerts {
  return {
    selfCreditsExhausted: (e) => {
      log(
        `event=self_credits_exhausted level=error environment=${e.environment} correlationId=${e.correlationId}`,
      );
    },
    duplicatePerson: (e) => {
      log(
        `event=identity_duplicate_person principalId=${e.tenant.principalId} projectId=${e.tenant.projectId} recipientId=${e.recipientId} existingRecipientId=${e.existingRecipientId}`,
      );
    },
  };
}
