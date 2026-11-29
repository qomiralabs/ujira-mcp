// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The Postgres image, in a module of its own with no imports, so a script
// run directly by node can read it. A module that imports a sibling with a
// .js specifier cannot be loaded that way.
//
// Pinned by digest, so the server is identical on a developer machine and in
// CI: an image that differs between the two can hide a defect in one of them,
// and a tag alone can be moved to another build. docker-compose.yml runs the
// same one.
export const POSTGRES_IMAGE =
  'postgres:17.6@sha256:00bc86618629af00d2937fdc5a5d63db3ff8450acf52f0636ec813c7f4902929';
