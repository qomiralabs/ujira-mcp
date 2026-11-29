// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// A QR code drawn as one SVG path, dark on a light tile in both themes so
// every phone camera reads it. It encodes exactly the string it is given.

import { useMemo } from 'react';

import { encodeQr, qrPath } from '../lib/qr';

const MARGIN = 4;

export function QrCode({ value, label }: { value: string; label: string }) {
  const { side, d } = useMemo(() => {
    const qr = encodeQr(value);
    return { side: qr.size + MARGIN * 2, d: qrPath(qr, MARGIN) };
  }, [value]);
  return (
    <svg
      className="qr"
      viewBox={`0 0 ${String(side)} ${String(side)}`}
      role="img"
      aria-label={label}
      shapeRendering="crispEdges"
    >
      <rect className="qr-ground" width={side} height={side} />
      <path className="qr-ink" d={d} />
    </svg>
  );
}
