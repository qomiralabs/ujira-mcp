// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The /v1 rate limit buckets on Postgres. A bucket belongs to no tenant, so
// each take is its own unscoped transaction through the repository, which
// runs the one bucket function and nothing else.

import { rateLimits, type Database } from '../db/index.js';
import type { BucketStore } from './rate-limit.js';

export function databaseBucketStore(db: Database): BucketStore {
  return {
    take: (buckets) => db.unscoped((tx) => rateLimits.take(tx, buckets)),
  };
}
