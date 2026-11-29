// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The MCP server over Streamable HTTP, for a public URL anyone can add as a
// connector. Stateless: every POST gets a fresh server and transport, so no
// session lives in memory and a restart loses nothing but the rate limit
// counts. Each binding's guard carries the safety: the demo's for /mcp, the
// console's for /m/<id>/mcp, which with sign in on pays only for the
// mandate owner's session.
//
// Every answer this file writes itself is a fixed message. Nothing a caller
// sends, and nothing from an internal error, is echoed back or logged.

import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

import { REQUEST_ID_HEADER } from '../api/context.js';
import { envelope } from '../api/errors.js';
import type { V1Handler } from '../api/node.js';
import type { PayoutEngine } from '../engine/engine.js';
import { logLine, withLogContext } from '../log.js';
import type { HealthReport } from '../server/health.js';
import { clientAddress, rateKey, type HttpSettings } from './public.js';
import { createMcpServer, type ServerOptions } from './server.js';

/** One engine with the guard and notes it is served with. */
export interface McpBinding {
  readonly engine: PayoutEngine;
  readonly options: ServerOptions;
}

/**
 * Routes beyond /mcp and /healthz, such as the console API and its pages.
 * The server owns body limits, timeouts and the caller's address; the
 * handler owns everything it answers.
 */
export interface ExtraRoutes {
  /**
   * The binding for /m/<id>/mcp, or undefined when that mandate is not served
   * here. It sees the request, so what it serves can depend on who is asking.
   */
  mandateMcp(
    id: string,
    client: string,
    req: IncomingMessage,
  ): McpBinding | undefined | Promise<McpBinding | undefined>;
  /** Answers the request and returns true, or returns false to let the server say 404. */
  handle(req: IncomingMessage, res: ServerResponse, path: string, client: string): Promise<boolean>;
}

export interface HttpServerOptions {
  readonly settings: HttpSettings;
  /** The binding for /mcp, given the caller's rate limit key. Unset, /mcp is a plain 404. */
  readonly publicMcp?: (client: string) => McpBinding;
  /**
   * One line per request: method, route, status, time and request id. Never
   * addresses, raw paths or bodies. Every line written while a request runs
   * carries its request id through the log context.
   */
  readonly log?: (line: string) => void;
  readonly now?: () => number;
  readonly extra?: ExtraRoutes;
  /** The public API under /v1. Unset, /v1 is a plain 404 like any unknown path. */
  readonly v1?: V1Handler;
  /** The deep health check at /healthz/deep. Unset, that path is handled like any other. */
  readonly deepHealth?: () => Promise<HealthReport>;
}

export class BodyTooLarge extends Error {}

export function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

/** A JSON-RPC error with no id, the shape MCP clients expect from a refused POST. */
function rpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
  headers?: Record<string, string>,
) {
  send(res, status, { jsonrpc: '2.0', error: { code, message }, id: null }, headers);
}

export function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      reject(new BodyTooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        req.off('data', onData);
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

/** /m/<mandate>/mcp, the per mandate connector URL. */
const MANDATE_MCP = /^\/m\/(C[A-Z2-7]{55})\/mcp$/;

function isV1(path: string): boolean {
  return path === '/v1' || path.startsWith('/v1/');
}

/** The path label a log line carries: a route, never an address. */
function routeLabel(path: string): string {
  if (path === '/mcp' || path === '/healthz' || path === '/healthz/deep') return path;
  if (isV1(path)) return '/v1';
  if (MANDATE_MCP.test(path)) return '/m/:id/mcp';
  if (path.startsWith('/api/')) return '/api';
  return 'other';
}

export function createHttpServer(options: HttpServerOptions): Server {
  const { settings, extra, v1, publicMcp, deepHealth } = options;
  const log = options.log ?? (() => undefined);
  const now = options.now ?? Date.now;
  const allowed = new Set(settings.allowedOrigins);

  async function mcp(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    bind: (client: string) => McpBinding | undefined | Promise<McpBinding | undefined>,
  ): Promise<void> {
    // Browsers send Origin; server to server clients do not, and are let in.
    const origin = req.headers.origin;
    if (origin !== undefined && !allowed.has(origin.replace(/\/+$/, '').toLowerCase())) {
      rpcError(res, 403, -32000, 'This origin may not call this server');
      return;
    }
    if (req.method !== 'POST') {
      // Stateless: no stream to open with GET and no session to end with DELETE.
      // The path matched a fixed pattern, so echoing it repeats nothing the caller chose freely.
      rpcError(res, 405, -32000, `Method not allowed; POST JSON-RPC to ${path}`, {
        allow: 'POST',
      });
      return;
    }
    const client = rateKey(clientAddress(req.headers, req.socket.remoteAddress, settings.clientIp));
    const binding = await bind(client);
    if (binding === undefined) {
      rpcError(res, 404, -32000, 'This server does not serve that mandate');
      return;
    }
    let raw: Buffer;
    try {
      raw = await readBody(req, settings.maxBodyBytes);
    } catch (error) {
      if (!(error instanceof BodyTooLarge)) throw error;
      rpcError(res, 413, -32000, 'The request body is too large', { connection: 'close' });
      // Drop the rest unread instead of buffering it.
      req.resume();
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      rpcError(res, 400, -32700, 'Parse error');
      return;
    }

    const server = createMcpServer(binding.engine, {
      ...binding.options,
      onInternalError: (name) => {
        log(`internal error (${name})`);
      },
    });
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    // The SDK's own types disagree under exactOptionalPropertyTypes (its
    // getters may return undefined where Transport says they may not).
    await server.connect(transport as Transport);
    await transport.handleRequest(req, res, body);
  }

  const clientOf = (req: IncomingMessage) =>
    rateKey(clientAddress(req.headers, req.socket.remoteAddress, settings.clientIp));

  async function route(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    requestId: string | undefined,
  ): Promise<void> {
    if (v1 !== undefined && requestId !== undefined) {
      await v1(req, res, { requestId, client: clientOf(req) });
      return;
    }
    if (path === '/healthz') {
      if (req.method === 'GET' || req.method === 'HEAD') send(res, 200, { status: 'ok' });
      else send(res, 405, { error: 'method not allowed' }, { allow: 'GET' });
      return;
    }
    if (path === '/healthz/deep' && deepHealth !== undefined) {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const report = await deepHealth();
        // Only down fails, so a degraded service still reads as reachable.
        send(res, report.status === 'down' ? 503 : 200, report, { 'cache-control': 'no-store' });
      } else send(res, 405, { error: 'method not allowed' }, { allow: 'GET' });
      return;
    }
    if (path === '/mcp' && publicMcp !== undefined) {
      await mcp(req, res, path, publicMcp);
      return;
    }
    if (extra !== undefined) {
      const id = MANDATE_MCP.exec(path)?.[1];
      if (id !== undefined) {
        await mcp(req, res, path, (client) => extra.mandateMcp(id, client, req));
        return;
      }
      if (await extra.handle(req, res, path, clientOf(req))) return;
    }
    send(res, 404, { error: 'not found' });
  }

  /** Each API answers in its own error shape; everything else is JSON-RPC. */
  function failure(
    res: ServerResponse,
    path: string,
    requestId: string | undefined,
    status: number,
    message: string,
  ) {
    if (requestId !== undefined) {
      // /v1 has no timeout code of its own; the status tells a client it may retry.
      send(res, status, envelope('INTERNAL', message, requestId), {
        [REQUEST_ID_HEADER]: requestId,
        'cache-control': 'no-store',
      });
    } else if (path.startsWith('/api/')) {
      send(res, status, {
        error: { code: status === 504 ? 'timeout' : 'internal_error', message },
      });
    } else {
      rpcError(res, status, status === 504 ? -32000 : -32603, message);
    }
  }

  const server = createServer((req, res) => {
    const started = now();
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    const known = routeLabel(path);
    // Every request gets an id for the log. /v1 also answers with it, so a
    // caller can quote it; it is made here so even an answer this layer
    // writes, such as a timeout, carries it. Other routes keep their answers
    // as they were.
    const id = randomUUID();
    const requestId = v1 !== undefined && isV1(path) ? id : undefined;
    // A payout waits for the ledger, so the limit is generous, but nothing waits forever.
    const deadline = setTimeout(() => {
      failure(res, path, requestId, 504, 'The request took too long');
    }, settings.requestTimeoutMs);
    res.on('close', () => {
      clearTimeout(deadline);
      log(
        logLine('http_request', {
          requestId: id,
          method: req.method ?? '?',
          route: known,
          status: res.statusCode,
          ms: now() - started,
        }),
      );
    });
    withLogContext({ requestId: id }, () => route(req, res, path, requestId)).catch(
      (error: unknown) => {
        log(
          logLine('http_request_failed', {
            requestId: id,
            route: known,
            error: error instanceof Error ? error.name : 'NonError',
          }),
        );
        failure(res, path, requestId, 500, 'Internal error');
      },
    );
  });
  // Receiving the request is bounded separately from answering it, so a slow
  // sender cannot hold a socket open.
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  // Longer than the platform proxy keeps idle connections, so it never reuses one we closed.
  server.keepAliveTimeout = 75_000;
  return server;
}
