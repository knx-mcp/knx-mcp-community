/**
 * KNX-MCP
 * Routes MCP requests to named ETS endpoints with isolated sessions and bounded messages.
 * Recovery never automatically replays modifying calls with uncertain outcomes.
 *
 * Copyright (c) 2026 Gerald Docenko
 * SPDX-License-Identifier: MIT
 */
'use strict';

const { TextDecoder } = require('node:util');
const net = require('node:net');
const { isReadOnly, toolMetadata } = require('./tool-metadata');
const {
  ConnectorError,
  requireValue,
  hash,
  canonical,
  readProfiles,
  rememberProfiles,
} = require('./connection-settings');
const { createTransport } = require('./transport');

const { VERSION, clientInfo } = require('./version');
const { errorHint, serverMetadata } = require('./diagnostics');
const SETUP_TIMEOUT_MS = 15000;
// Offline targets are tried again by themselves (1.0.7): ETS started after Claude,
// or a project opened later, no longer needs a manual refresh or restart.
const RETRY_DELAYS_MS = [5000, 15000, 30000, 60000];
const PROBE_TIMEOUT_MS = 3000;
const UNVERIFIED_NOTE = 'certificate not verified';
const PROTOCOL = '2025-06-18';
const MESSAGE_LIMIT = 16 * 1024 * 1024;
const READ_NOTICE =
  'SESSION_RECOVERED: This ETS connection was initialized again; previous results may be stale. Before the next change, call ets_list_projects and read the affected objects again with "project" set to the current project key.';
const WRITE_NOTICE =
  'PROJECT_RECHECK_REQUIRED: This call was not executed. The ETS connection was initialized again. List its current projects and read the affected objects using the current project key, then consciously repeat the intended change with that project key. An earlier operation with a lost response may already have executed.';

function toolError(code, message) {
  return {
    content: [{ type: 'text', text: message }],
    structuredContent: { error: { code, message } },
    isError: true,
  };
}
class RpcError extends Error {
  constructor(rpcCode, message) {
    super(message);
    this.rpcCode = rpcCode;
  }
}
function transportCode(error) {
  if (error instanceof ConnectorError) return error.code;
  const allowed = new Set([
    'ECONNREFUSED',
    'ECONNRESET',
    'ECONNABORTED',
    'EACCES',
    'EPERM',
    'ENETUNREACH',
    'EADDRNOTAVAIL',
    'EPROTO',
    'ETIMEDOUT',
    'ENOTFOUND',
    'EHOSTUNREACH',
    'CERT_HAS_EXPIRED',
    'CERT_NOT_YET_VALID',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'ERR_TLS_CERT_ALTNAME_INVALID',
  ]);
  return allowed.has(error?.code) ? error.code : 'TLS_OR_NETWORK_FAILURE';
}
// What stands behind TLS_OR_NETWORK_FAILURE: only Node's fixed code and system
// call name, never a message, address or server text (1.0.7).
function transportDetail(error) {
  if (transportCode(error) !== 'TLS_OR_NETWORK_FAILURE') return null;
  const code =
    typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code)
      ? error.code
      : null;
  const syscall =
    typeof error?.syscall === 'string' && /^[a-z]{2,24}$/.test(error.syscall)
      ? error.syscall
      : null;
  if (!code && !syscall)
    return {
      code: null,
      syscall: null,
      kind:
        typeof error?.name === 'string' && /^[A-Za-z]{2,40}$/.test(error.name) ? error.name : null,
    };
  return { code, syscall };
}
// The TCP probe only where it tells something new (1.0.8): a refused connection
// (ECONNREFUSED), a reset or TLS error after the connection was made and a
// certificate or HTTP answer already prove that the port is reachable.
const PROBE_CODES = new Set([
  'EACCES',
  'EPERM',
  'ETIMEDOUT',
  'ECONNABORTED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EADDRNOTAVAIL',
  'CONNECTION_SETUP_TIMEOUT',
  'TLS_OR_NETWORK_FAILURE',
]);
function probeWorthy(code) {
  return PROBE_CODES.has(code || '');
}
function retryWorthy(code) {
  return /^(E[A-Z]+|TLS_OR_NETWORK_FAILURE|CONNECTION_SETUP_TIMEOUT|REQUEST_TIMEOUT|HTTP_5\d\d)$/.test(
    code || '',
  );
}

// The ETS App answers an unknown session id with a new context of its own and says so
// in the warnings. Its tool catalog, version and instructions may have changed with it.
function serverRecovered(result) {
  const warnings = result?.structuredContent?.warnings;
  if (Array.isArray(warnings))
    return warnings.some((w) => typeof w === 'string' && w.startsWith('SESSION_RECOVERED'));
  for (const block of Array.isArray(result?.content) ? result.content : []) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue;
    if (!block.text.includes('SESSION_RECOVERED')) continue;
    try {
      const parsed = JSON.parse(block.text);
      if (
        Array.isArray(parsed?.warnings) &&
        parsed.warnings.some((w) => typeof w === 'string' && w.startsWith('SESSION_RECOVERED'))
      )
        return true;
    } catch {}
  }
  return false;
}

function projectKeysOf(name, result) {
  if (name !== 'ets_list_projects' || result?.isError) return null;
  let payload = result.structuredContent;
  if (!payload) {
    try {
      payload = JSON.parse(result.content.find((c) => c.type === 'text')?.text || 'null');
    } catch {}
  }
  if (!Array.isArray(payload?.data?.projects) || payload.data.projects.length > 256) return null;
  return new Set(
    payload.data.projects.map((p) => p.key).filter((k) => typeof k === 'string' && k.length <= 256),
  );
}

class Endpoint {
  constructor(profile, options = {}) {
    this.profile = profile;
    this.state = 'not_started';
    this.phase = null;
    this.refreshing = null;
    this.setupController = null;
    this.setupTimeout = options.setupTimeoutMs || SETUP_TIMEOUT_MS;
    this.changed = options.changed || (() => {});
    this.diagnostic = options.diagnostic || (() => {});
    this.session = null;
    this.protocol = PROTOCOL;
    this.serial = 0;
    this.pending = new Set();
    this.closed = false;
    this.catalog = [];
    this.instructions = '';
    this.serverInfo = null;
    this.lastTransportError = null;
    this.lastTransportDetail = null;
    this.lastCallError = null;
    this.tcpProbe = null;
    this.certificate = null;
    this.handshakeAbort = null;
    this.lastHandshakeAborted = false;
    this.retryAttempts = 0;
    this.retryTimer = null;
    this.retryAt = null;
    this.autoRetry = options.autoRetry !== false;
    this.retryDelays = Array.isArray(options.retryDelaysMs)
      ? options.retryDelaysMs
      : RETRY_DELAYS_MS;
    this.chain = Promise.resolve();
    this.started = false;
    this.recovered = false;
    this.changeWarned = false;
    this.checkedProjects = new Map();
    this.admittedCalls = 0;
    this.recoveryBarrier = 0;
    this.knownProjectKeys = new Set();
    this.noticePending = false;
    const transport = createTransport(profile, {
      allowUntrusted: options.allowUntrusted === true,
      onCertificate: (info) => this.certificateSeen(info),
      onHandshakeAborted: (info) => {
        this.handshakeAbort = info.code;
      },
    });
    this.transport = transport.client;
    this.agent = transport.agent;
  }
  get unverified() {
    return !!this.certificate && this.certificate.accepted && !this.certificate.verified;
  }
  certificateSeen(info) {
    const before = this.unverified;
    this.handshakeAbort = null;
    this.certificate = info;
    if (!info.verified)
      this.report(info.accepted ? 'certificate_accepted_unverified' : 'certificate_refused', {
        code: info.code,
      });
    // The tool descriptions carry the warning; publish the change.
    if (before !== this.unverified) setImmediate(() => this.changed());
  }
  // Remember what failed and why, then check whether the port answers at all.
  transportFailed(error) {
    this.lastTransportError = transportCode(error);
    this.lastTransportDetail = transportDetail(error);
    // The server ended the TLS setup before showing a certificate (1.0.8).
    this.lastHandshakeAborted =
      this.handshakeAbort !== null &&
      (this.handshakeAbort === error?.code || this.handshakeAbort === this.lastTransportError);
    this.handshakeAbort = null;
    if (this.lastHandshakeAborted) this.tcpProbe = null;
    else if (probeWorthy(this.lastTransportError)) this.probeTcp();
  }
  get transportHint() {
    if (!this.lastTransportError) return null;
    return errorHint(this.lastHandshakeAborted ? 'TLS_HANDSHAKE_ABORTED' : this.lastTransportError);
  }
  transportRecovered() {
    this.lastTransportError = null;
    this.lastTransportDetail = null;
    this.lastHandshakeAborted = false;
    this.tcpProbe = null;
  }
  // A plain TCP connect, nothing is sent: tells a blocked or closed port apart from
  // a TLS or HTTP problem on an open one (1.0.7).
  probeTcp() {
    if (this.closed || this.probing) return;
    this.probing = true;
    const url = this.profile.url;
    const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    let finished = false;
    const socket = net.connect({ host, port });
    const finish = (reachable, error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.destroy();
      this.probing = false;
      // Recovered meanwhile: the probe result is no longer needed.
      if (!this.lastTransportError) return;
      const code =
        typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code)
          ? error.code
          : error
            ? 'PROBE_FAILED'
            : null;
      this.tcpProbe = { reachable, code, at: new Date().toISOString() };
      this.report('tcp_probe', { reachable, code });
      if (!this.closed) this.changed();
    };
    const timer = setTimeout(() => finish(false, { code: 'ETIMEDOUT' }), PROBE_TIMEOUT_MS);
    timer.unref?.();
    socket.once('connect', () => finish(true, null));
    socket.once('error', (error) => finish(false, error));
  }
  scheduleRetry() {
    if (this.closed || !this.autoRetry || this.retryTimer) return;
    const delay = this.retryDelays[Math.min(this.retryAttempts, this.retryDelays.length - 1)];
    this.retryAttempts++;
    this.retryAt = Date.now() + delay;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.retryAt = null;
      if (!this.closed && this.state === 'offline') this.refresh();
    }, delay);
    this.retryTimer.unref?.();
  }
  cancelRetry() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.retryAt = null;
  }
  report(event, extra = {}) {
    try {
      this.diagnostic({ event, target: this.profile.id.slice(0, 8), ...extra });
    } catch {}
  }
  // Serialize each endpoint independently; a slow/offline site cannot select another target.
  enqueue(action) {
    const pending = this.chain.then(() => {
      requireValue(!this.closed, 'CONNECTOR_STOPPED');
      return action();
    });
    this.chain = pending.catch(() => {});
    return pending;
  }
  async post(method, params, notification = false, signal) {
    requireValue(!this.closed, 'CONNECTOR_STOPPED');
    if (signal?.aborted)
      throw signal.reason instanceof ConnectorError
        ? signal.reason
        : new ConnectorError('REQUEST_CANCELLED');
    const started = Date.now();
    this.phase = method;
    this.report('request_started', { phase: method });
    const id = notification ? undefined : ++this.serial;
    const bytes = Buffer.from(
      JSON.stringify({
        jsonrpc: '2.0',
        ...(notification ? {} : { id }),
        method,
        ...(params === undefined ? {} : { params }),
      }),
    );
    requireValue(bytes.length <= MESSAGE_LIMIT, 'REQUEST_TOO_LARGE');
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Content-Length': bytes.length,
      Authorization: 'Bearer ' + this.profile.key,
      'User-Agent': 'knx-mcp-claude/' + VERSION,
    };
    if (this.session) headers['Mcp-Session-Id'] = this.session;
    if (method !== 'initialize') headers['MCP-Protocol-Version'] = this.protocol;
    return new Promise((resolve, reject) => {
      let settled = false;
      const req = this.transport.request(
        this.profile.url,
        { method: 'POST', headers, agent: this.agent },
        (res) => {
          // Refuse redirects before reading a body. Credentials never follow Location.
          if (res.statusCode >= 300 && res.statusCode < 400) {
            req.destroy(new ConnectorError('REDIRECT_REFUSED'));
            finishError(new ConnectorError('REDIRECT_REFUSED'));
            return;
          }
          let total = 0;
          const chunks = [];
          res.on('data', (chunk) => {
            total += chunk.length;
            if (total > MESSAGE_LIMIT) req.destroy(new ConnectorError('RESPONSE_TOO_LARGE'));
            else chunks.push(chunk);
          });
          res.on('error', finishError);
          res.on('close', () => {
            if (!res.complete) finishError(new ConnectorError('RESPONSE_INCOMPLETE'));
          });
          res.on('end', () => {
            if (settled) return;
            try {
              const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
              let body = null;
              if (text) body = JSON.parse(text);
              if (
                res.statusCode === 404 &&
                ['session_not_found', 'session_refused'].includes(body?.error)
              )
                throw new ConnectorError('SESSION_EXPIRED', 404);
              if (res.statusCode < 200 || res.statusCode >= 300)
                throw new ConnectorError('HTTP_' + res.statusCode, res.statusCode);
              if (notification) {
                requireValue(
                  res.statusCode === 202 || (body && body.result),
                  'NOTIFICATION_RESPONSE_INVALID',
                );
                finish(null);
                return;
              }
              requireValue(
                body && body.jsonrpc === '2.0' && body.id === id,
                'RPC_RESPONSE_INVALID',
              );
              if (body.error)
                throw new ConnectorError(
                  'RPC_' + (Number.isInteger(body.error.code) ? body.error.code : 'ERROR'),
                );
              requireValue(Object.hasOwn(body, 'result'), 'RPC_RESULT_MISSING');
              const session = res.headers['mcp-session-id'];
              if (method === 'initialize') {
                requireValue(
                  typeof session === 'string' && /^[\x21-\x7e]{1,128}$/.test(session),
                  'SESSION_HEADER_REQUIRED',
                );
                this.session = session;
              } else if (session && session !== this.session)
                throw new ConnectorError('SESSION_CHANGED_UNEXPECTEDLY');
              finish(body.result);
            } catch (e) {
              finishError(e instanceof ConnectorError ? e : new ConnectorError('RESPONSE_INVALID'));
            }
          });
        },
      );
      const timer = setTimeout(
        () => req.destroy(new ConnectorError('REQUEST_TIMEOUT')),
        method === 'tools/call' ? 180000 : 15000,
      );
      const abort = () =>
        req.destroy(
          signal?.reason instanceof ConnectorError
            ? signal.reason
            : new ConnectorError('REQUEST_CANCELLED'),
        );
      function cleanup() {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      }
      const endpoint = this;
      function finish(value) {
        if (settled) return;
        settled = true;
        cleanup();
        endpoint.pending.delete(req);
        endpoint.report('request_completed', { phase: method, duration_ms: Date.now() - started });
        resolve(value);
      }
      function finishError(error) {
        if (settled) return;
        settled = true;
        cleanup();
        endpoint.pending.delete(req);
        endpoint.report('request_failed', {
          phase: method,
          code: transportCode(error),
          duration_ms: Date.now() - started,
        });
        reject(error);
      }
      this.pending.add(req);
      req.on('error', finishError);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      else req.end(bytes);
    });
  }
  // Best effort: release a replaced session so it does not hold one of the App's client
  // slots until it expires. Failures and refusals are ignored; nothing is retried.
  endSession(session) {
    if (!session || this.closed) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.pending.delete(req);
        resolve();
      };
      const req = this.transport.request(
        this.profile.url,
        {
          method: 'DELETE',
          headers: {
            Authorization: 'Bearer ' + this.profile.key,
            'Mcp-Session-Id': session,
            'MCP-Protocol-Version': this.protocol,
            'User-Agent': 'knx-mcp-claude/' + VERSION,
          },
          agent: this.agent,
        },
        (res) => {
          res.resume();
          res.on('end', finish);
          res.on('error', finish);
          res.on('close', finish);
        },
      );
      const timer = setTimeout(() => req.destroy(), 5000);
      this.pending.add(req);
      req.on('error', finish);
      req.on('close', finish);
      req.end();
    });
  }
  // A fresh initialize for current version, instructions and catalog. The new context
  // keeps the recovery barrier: changes need a project recheck first.
  async renew(signal) {
    const previous = this.session;
    this.session = null;
    await this.endSession(previous);
    await this.initialize(signal);
  }
  async initialize(parentSignal) {
    const controller = new AbortController();
    this.setupController = controller;
    const parentAbort = () => controller.abort(parentSignal.reason);
    parentSignal?.addEventListener('abort', parentAbort, { once: true });
    if (parentSignal?.aborted) parentAbort();
    this.state = 'connecting';
    this.lastTransportError = null;
    const timer = setTimeout(
      () => controller.abort(new ConnectorError('CONNECTION_SETUP_TIMEOUT')),
      this.setupTimeout,
    );
    this.report('connection_started');
    try {
      await this.initializeWithinDeadline(controller.signal);
      this.state = 'ready';
      this.phase = null;
      this.report('connection_ready', { tools: this.catalog.length });
    } catch (error) {
      this.session = null;
      this.catalog = [];
      this.transportFailed(error);
      this.state = 'offline';
      this.report('connection_failed', { code: this.lastTransportError, phase: this.phase });
      throw error;
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', parentAbort);
      if (this.setupController === controller) this.setupController = null;
      this.changed();
    }
  }
  async initializeWithinDeadline(signal) {
    this.session = null;
    const result = await this.post(
      'initialize',
      {
        protocolVersion: PROTOCOL,
        capabilities: {},
        clientInfo: { name: 'knx-mcp-claude', title: 'KNX-MCP', version: VERSION },
      },
      false,
      signal,
    );
    requireValue(
      ['2024-11-05', '2025-03-26', PROTOCOL].includes(result.protocolVersion),
      'PROTOCOL_UNSUPPORTED',
    );
    this.protocol = result.protocolVersion;
    this.instructions =
      typeof result.instructions === 'string' ? result.instructions.slice(0, 32768) : '';
    this.serverInfo = serverMetadata(result.serverInfo);
    await this.post('notifications/initialized', undefined, true, signal);
    await this.loadCatalog(signal);
    if (signal.aborted) throw signal.reason;
    this.transportRecovered();
    if (this.started) {
      this.recovered = true;
      this.changeWarned = false;
      this.checkedProjects.clear();
      this.recoveryBarrier = this.admittedCalls;
      this.knownProjectKeys.clear();
      this.noticePending = true;
    }
    this.started = true;
  }
  async loadCatalog(signal) {
    const collected = [];
    const cursors = new Set();
    let cursor;
    for (let page = 0; page < 16; page++) {
      const result = await this.post('tools/list', cursor ? { cursor } : {}, false, signal);
      requireValue(Array.isArray(result.tools), 'TOOL_CATALOG_INVALID');
      for (const tool of result.tools) {
        requireValue(
          typeof tool.name === 'string' &&
            /^[\w.\-]{1,128}$/.test(tool.name) &&
            tool.inputSchema?.type === 'object',
          'TOOL_DEFINITION_INVALID',
        );
        requireValue(!collected.some((t) => t.name === tool.name), 'DUPLICATE_UPSTREAM_TOOL');
        collected.push(tool);
        requireValue(collected.length <= 2048, 'TOO_MANY_TOOLS');
      }
      cursor = result.nextCursor;
      if (!cursor) {
        if (signal?.aborted) throw signal.reason;
        this.catalog = collected;
        return;
      }
      requireValue(
        typeof cursor === 'string' && cursor.length <= 2048 && !cursors.has(cursor),
        'TOOL_CURSOR_INVALID',
      );
      cursors.add(cursor);
    }
    throw new ConnectorError('TOO_MANY_TOOL_PAGES');
  }
  refresh(options = {}) {
    if (this.refreshing) return this.refreshing;
    const work = this.enqueue(async () => {
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new ConnectorError('CONNECTION_SETUP_TIMEOUT')),
        this.setupTimeout,
      );
      this.setupController = controller;
      try {
        if (!this.session) await this.initialize(controller.signal);
        else if (options.renew) await this.renew(controller.signal);
        else {
          try {
            await this.loadCatalog(controller.signal);
          } catch (e) {
            if (e.code !== 'SESSION_EXPIRED') throw e;
            // Reinitialization shares this refresh deadline and never retries a write.
            await this.initialize(controller.signal);
          }
        }
        this.transportRecovered();
        this.state = 'ready';
        this.phase = null;
      } catch (e) {
        // initialize() has already recorded a failure of its own.
        if (this.lastTransportError !== transportCode(e)) this.transportFailed(e);
        this.state = 'offline';
        this.session = null;
        this.catalog = [];
      } finally {
        clearTimeout(timer);
        if (this.setupController === controller) this.setupController = null;
      }
    });
    this.refreshing = work
      .catch(() => {})
      .finally(() => {
        this.refreshing = null;
        if (this.state === 'offline') this.scheduleRetry();
        else if (this.state === 'ready') {
          this.retryAttempts = 0;
          this.cancelRetry();
        }
        this.changed();
      });
    return this.refreshing;
  }
  async call(name, args, advertisedSchema, signal) {
    // Record admission before queuing so old queued calls cannot clear the recovery barrier.
    const sequence = ++this.admittedCalls;
    return this.enqueue(async () => {
      try {
        if (!this.session) await this.initialize(signal);
        let tool = this.catalog.find((t) => t.name === name);
        requireValue(
          tool && canonical(tool.inputSchema) === advertisedSchema,
          'TOOL_CATALOG_CHANGED',
        );
        const readOnly = isReadOnly(tool);
        if (this.recovered && !readOnly) {
          if (!this.changeWarned) {
            this.changeWarned = true;
            this.recoveryBarrier = this.admittedCalls;
            return toolError('PROJECT_RECHECK_REQUIRED', WRITE_NOTICE);
          }
          if (
            typeof args.project !== 'string' ||
            !this.checkedProjects.has(args.project) ||
            sequence <= this.checkedProjects.get(args.project)
          )
            return toolError('PROJECT_RECHECK_REQUIRED', WRITE_NOTICE);
        }
        let result;
        try {
          result = await this.post('tools/call', { name, arguments: args }, false, signal);
        } catch (e) {
          if (e.code !== 'SESSION_EXPIRED') throw e;
          await this.initialize(signal);
          tool = this.catalog.find((t) => t.name === name);
          requireValue(
            tool && canonical(tool.inputSchema) === advertisedSchema,
            'TOOL_CATALOG_CHANGED',
          );
          if (!readOnly || !isReadOnly(tool)) {
            this.changeWarned = true;
            this.recoveryBarrier = this.admittedCalls;
            return toolError('PROJECT_RECHECK_REQUIRED', WRITE_NOTICE);
          }
          result = await this.post('tools/call', { name, arguments: args }, false, signal); // One explicit pre-dispatch 404 only, never an uncertain network failure.
        }
        requireValue(result && Array.isArray(result.content), 'TOOL_RESULT_INVALID');
        const appRecovered = serverRecovered(result);
        if (!result.isError && readOnly && this.recovered) {
          const keys = projectKeysOf(name, result);
          if (keys) this.knownProjectKeys = keys;
          if (
            this.changeWarned &&
            sequence > this.recoveryBarrier &&
            this.knownProjectKeys.has(args.project) &&
            this.checkedProjects.size < 256
          )
            this.checkedProjects.set(args.project, sequence);
          if (this.noticePending) {
            this.noticePending = false;
            // The notice is the warning: calls sent after this answer came back
            // may recheck. Calls already admitted were sent without it and stay
            // behind the barrier. Until 1.0.5 the first change after a recovery
            // always failed once, even after a deliberate recheck.
            if (!this.changeWarned) {
              this.changeWarned = true;
              this.recoveryBarrier = this.admittedCalls;
            }
            // A 2025-06-18 server sends the data as structured content only.
            // Hosts then show the text blocks alone, and the notice would hide
            // the answer it came with.
            const hasText = result.content.some((c) => c && c.type === 'text');
            const data =
              !hasText && result.structuredContent !== undefined
                ? [{ type: 'text', text: JSON.stringify(result.structuredContent) }]
                : [];
            result = {
              ...result,
              // Hosts join text blocks without a separator.
              content: [{ type: 'text', text: READ_NOTICE + '\n\n' }, ...result.content, ...data],
            };
          }
        }
        if (appRecovered) {
          // The App restarted or lost the session and has already told the caller to
          // recheck. Pick up its current version, instructions and catalog now; a
          // restart with a new build otherwise stays invisible until Claude restarts.
          const keys = projectKeysOf(name, result);
          try {
            await this.renew();
            // The App's notice was this answer: count it as delivered, keep the barrier.
            this.noticePending = false;
            this.changeWarned = true;
            this.recoveryBarrier = this.admittedCalls;
            if (keys) this.knownProjectKeys = keys;
            this.report('catalog_renewed', { tools: this.catalog.length });
          } catch (error) {
            this.report('renew_failed', { code: transportCode(error) });
          }
        }
        // An application error is an answered call, not evidence of a broken connection.
        this.transportRecovered();
        this.lastCallError = result.isError ? 'TOOL_ERROR' : null;
        this.state = 'ready';
        this.phase = null;
        return result;
      } catch (e) {
        const code = transportCode(e);
        this.lastCallError = code;
        const operationError =
          /^RPC_-?\d+$/.test(code) ||
          ['TOOL_CATALOG_CHANGED', 'REQUEST_TOO_LARGE', 'REQUEST_CANCELLED'].includes(code);
        if (!operationError) {
          // Delivery is uncertain after a failed transport. Never replay a write here.
          // A later explicit call establishes a new context and retains the recovery barrier.
          this.transportFailed(e);
          this.state = 'offline';
          this.session = null;
          this.scheduleRetry();
        }
        this.phase = null;
        return toolError(
          code,
          this.profile.name +
            ': ' +
            code +
            '. ' +
            (this.lastHandshakeAborted ? this.transportHint : errorHint(code)) +
            (operationError
              ? ''
              : ' A modifying operation may already have executed; read the current state before repeating it.'),
        );
      }
    });
  }
  close() {
    this.closed = true;
    this.cancelRetry();
    this.setupController?.abort(new ConnectorError('CONNECTOR_STOPPED'));
    for (const req of this.pending) req.destroy(new ConnectorError('CONNECTOR_STOPPED'));
    this.agent.destroy();
  }
}

// Preserve the distinguishing end of a long connection name, such as its ETS version.
function shortenName(value, limit) {
  if (value.length <= limit) return value;
  const head = Math.ceil((limit - 1) / 2);
  return value.slice(0, head) + '-' + value.slice(-(limit - head - 1));
}
function connectionNamespaces(endpoints) {
  const entries = endpoints.map((endpoint) => ({
    endpoint,
    label:
      endpoint.profile.name
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^A-Za-z0-9-]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'ETS',
  }));
  const counts = new Map();
  for (const { label } of entries) {
    const key = label.toLowerCase();
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const used = new Set();
  return new Map(
    entries.map(({ endpoint, label }) => {
      // Reserve namespaces for all configured endpoints, including those still offline.
      // Catalog completion order must never change an existing route's target.
      const name =
        label.length <= 32 && counts.get(label.toLowerCase()) === 1
          ? label
          : shortenName(label, 23) + '_' + endpoint.profile.id.slice(0, 8);
      requireValue(!used.has(name.toLowerCase()), 'TOOL_ROUTE_COLLISION');
      used.add(name.toLowerCase());
      return [endpoint, name];
    }),
  );
}
function routedToolName(namespace, upstreamName) {
  const budget = 64 - namespace.length - 2;
  const readable = upstreamName.replace(/[^A-Za-z0-9_-]/g, '_');
  const suffix =
    readable === upstreamName && readable.length <= budget
      ? readable
      : readable.slice(0, budget - 9) + '_' + hash(upstreamName).slice(0, 8);
  return namespace + '__' + suffix;
}

class Connector {
  constructor(profiles, options = {}) {
    this.closed = false;
    this.clientReady = false;
    this.notificationScheduled = false;
    this.catalogSignature = '';
    this.notify = options.notify || (() => {});
    this.setupErrors = [...(options.setupErrors || [])];
    this.endpoints = [];
    for (const profile of profiles) {
      try {
        this.endpoints.push(
          new Endpoint(profile, { ...options, changed: () => this.endpointChanged() }),
        );
      } catch (error) {
        this.setupErrors.push({
          source: profile.source || 'connection',
          code: transportCode(error),
          message: 'Connection transport could not be created. Other targets remain available.',
        });
      }
    }
    this.tools = new Map();
    this.initialized = false;
    this.initializing = false;
  }
  async refresh() {
    await Promise.all(this.endpoints.map((endpoint) => endpoint.refresh()));
    this.rebuildTools();
  }
  endpointChanged() {
    if (this.closed) return;
    this.rebuildTools();
  }
  // Control tools schedule independent attempts, rather than waiting for every location.
  beginRefresh(id, renew = false) {
    const targets =
      id === undefined ? this.endpoints : this.endpoints.filter((e) => e.profile.id === id);
    requireValue(id === undefined || targets.length === 1, 'UNKNOWN_CONNECTION');
    for (const endpoint of targets)
      endpoint
        .refresh({ renew })
        .catch((error) => endpoint.report('refresh_failed', { code: transportCode(error) }));
  }
  initializedNotification() {
    if (!this.initialized || this.clientReady || this.closed) return;
    this.clientReady = true;
    this.beginRefresh();
  }
  // Names are presentation; the endpoint ID is the actual route discriminator.
  rebuildTools() {
    const tools = new Map();
    const namespaces = connectionNamespaces(this.endpoints);
    for (const endpoint of this.endpoints) {
      for (const upstream of endpoint.catalog) {
        const name = routedToolName(namespaces.get(endpoint), upstream.name);
        requireValue(!tools.has(name), 'TOOL_ROUTE_COLLISION');
        const visible = toolMetadata(
          {
            ...upstream,
            name,
            title:
              upstream.title ||
              upstream.annotations?.title ||
              upstream.name.replace(/[_.-]+/g, ' '),
            // An accepted unverified certificate is said on every tool (1.0.7).
            description:
              '[' +
              endpoint.profile.name +
              (endpoint.unverified ? ' \u00b7 ' + UNVERIFIED_NOTE : '') +
              '] ' +
              (upstream.description || ''),
          },
          endpoint.profile.name,
        );
        tools.set(name, {
          endpoint,
          upstream,
          visible,
          schema: canonical(upstream.inputSchema),
        });
      }
    }
    this.tools = tools;
    const signature = canonical([...tools.values()].map((route) => route.visible));
    if (signature !== this.catalogSignature) {
      this.catalogSignature = signature;
      // Publish each ready site's catalogue independently, after the host's initialized notification.
      if (this.clientReady && !this.notificationScheduled && !this.closed) {
        this.notificationScheduled = true;
        setImmediate(() => {
          this.notificationScheduled = false;
          if (!this.closed) {
            try {
              this.notify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
            } catch {}
          }
        });
      }
    }
  }
  status() {
    return this.endpoints.map((e) => ({
      id: e.profile.id,
      name: e.profile.name,
      connected: e.state === 'ready' && !!e.session && !e.lastTransportError,
      state: e.state,
      phase: e.phase,
      source: e.profile.source || null,
      refreshing: !!e.refreshing,
      instructions: e.instructions,
      // Retain error as a transport-only compatibility alias.
      error: e.lastTransportError,
      transport_error: e.lastTransportError,
      transport_hint: e.transportHint,
      tls_handshake_aborted: e.lastHandshakeAborted,
      transport_detail: e.lastTransportDetail,
      tcp_probe: e.tcpProbe,
      next_retry_in_s: e.retryAt ? Math.max(0, Math.round((e.retryAt - Date.now()) / 1000)) : null,
      certificate: e.certificate
        ? {
            verified: e.certificate.verified,
            accepted: e.certificate.accepted,
            code: e.certificate.code,
            presented: e.certificate.presented,
            expected_sha256: e.profile.trust === 'profile' ? e.profile.fingerprint : null,
          }
        : null,
      certificate_warning: e.unverified
        ? 'The certificate of this ETS endpoint was not verified (' +
          e.certificate.code +
          ') and was accepted because untrusted certificates are allowed in the extension settings. ' +
          'Another program may sit between Claude and ETS, for example security software that inspects HTTPS. ' +
          'Tell the user before changes and compare certificate.presented with the certificate in the KNX-MCP panel.'
        : null,
      profile_change: e.profile.profileChange
        ? {
            previous_endpoint: e.profile.profileChange.previous_endpoint,
            previous_sha256: e.profile.profileChange.previous_sha256,
            endpoint: e.profile.url.href,
            sha256: e.profile.trust === 'profile' ? e.profile.fingerprint : null,
          }
        : null,
      profile_change_notice: e.profile.profileChange
        ? 'The selected profile file was replaced since it was last used: ' +
          (e.profile.profileChange.previous_endpoint !== e.profile.url.href
            ? 'address'
            : 'certificate') +
          ' changed. The new file is used. Tell the user once; if the user did not export it, stop and check the KNX-MCP panel.'
        : null,
      last_call_error: e.lastCallError,
      call_hint: e.lastCallError ? errorHint(e.lastCallError) : null,
      server: e.serverInfo,
      tools: e.catalog.length,
      protocol: e.protocol,
      recovered: e.recovered,
      transport: e.profile.url.protocol.slice(0, -1),
      trust: e.profile.trust,
    }));
  }
  async handle(request, signal) {
    if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string')
      throw new ConnectorError('INVALID_REQUEST');
    const params = request.params || {};
    if (
      !['initialize', 'notifications/initialized', 'ping', 'tools/list', 'tools/call'].includes(
        request.method,
      )
    )
      throw new RpcError(-32601, 'Method not found.');
    if (request.method === 'ping') return {};
    if (request.method === 'initialize') {
      requireValue(!this.initialized && !this.initializing, 'ALREADY_INITIALIZED');
      // A local handshake is independent of upstream availability and configuration errors.
      this.initialized = true;
      return {
        protocolVersion: ['2024-11-05', '2025-03-26', PROTOCOL].includes(params.protocolVersion)
          ? params.protocolVersion
          : PROTOCOL,
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'knx-mcp-claude', title: 'KNX-MCP', version: VERSION },
        instructions:
          'Each tool prefix names exactly one configured ETS endpoint. Never substitute another endpoint when one is unavailable. Select the current project explicitly before changes. After recovery, read current projects and objects and obey PROJECT_RECHECK_REQUIRED; do not replay uncertain writes. knx_connections reports connection states, configuration errors and per-target server instructions. Read the current target instructions before using its tools. Invalid profiles must be exported again as knx-mcp-claude/v1. knx_refresh_connections schedules retries without waiting for other sites. Tools are announced as each site becomes ready; offline sites never block local status.\n' +
          this.endpoints.map((e) => '[' + e.profile.name + ']\n' + e.instructions).join('\n'),
      };
    }
    requireValue(this.initialized, 'INITIALIZE_REQUIRED');
    if (request.method === 'notifications/initialized') {
      this.initializedNotification();
      return null;
    }
    if (request.method === 'ping') return {};
    if (request.method === 'tools/list')
      return {
        tools: [
          toolMetadata({
            name: 'knx_connections',
            title: 'KNX-MCP connections',
            description:
              'Lists configured ETS states, configuration errors, tool counts and server usage instructions without credentials. Offline targets are tried again right away and otherwise by themselves after 5, 15, 30 and then every 60 seconds. For a failure it reports transport_detail (the underlying system code), tcp_probe (whether the port accepts connections at all) and, for HTTPS, the certificate the server presented. certificate_warning means an unverified certificate was accepted by the user setting. profile_change means a selected profile file was replaced since its last use; the new file is used.',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            annotations: { readOnlyHint: true, openWorldHint: false },
          }),
          toolMetadata({
            name: 'knx_refresh_connections',
            title: 'Refresh KNX-MCP connections',
            description:
              'Schedules connection and catalog refresh without waiting for other sites. Optionally select a connection ID from knx_connections. Each connected site is initialized again, so version, instructions and tools are current; list its projects and read again before the next change. Does not modify ETS projects. Tools appear through list_changed when each target is ready.',
            inputSchema: {
              type: 'object',
              properties: { connection: { type: 'string', maxLength: 32 } },
              additionalProperties: false,
            },
            annotations: { readOnlyHint: true, openWorldHint: true },
          }),
          ...Array.from(this.tools.values(), (route) => route.visible),
        ],
      };
    if (request.method === 'tools/call') {
      if (params.name === 'knx_connections' || params.name === 'knx_refresh_connections') {
        if (params.name === 'knx_refresh_connections') {
          const args = params.arguments || {};
          requireValue(
            typeof args === 'object' &&
              !Array.isArray(args) &&
              Object.keys(args).every((key) => key === 'connection') &&
              (args.connection === undefined || typeof args.connection === 'string'),
            'ARGUMENTS_INVALID',
          );
          this.beginRefresh(args.connection, true);
        } else {
          // Looking at the status tries offline targets again at once (1.0.7).
          for (const endpoint of this.endpoints)
            if (endpoint.state === 'offline' && !endpoint.refreshing) {
              endpoint.cancelRetry();
              endpoint
                .refresh()
                .catch((error) =>
                  endpoint.report('refresh_failed', { code: transportCode(error) }),
                );
            }
        }
        const data = {
          client: clientInfo(),
          connections: this.status(),
          setup_errors: this.setupErrors,
        };
        return {
          content: [{ type: 'text', text: JSON.stringify(data) }],
          structuredContent: data,
          isError: false,
        };
      }
      const route = this.tools.get(params.name);
      requireValue(route, 'UNKNOWN_TOOL');
      requireValue(
        params.arguments === undefined ||
          (params.arguments &&
            typeof params.arguments === 'object' &&
            !Array.isArray(params.arguments)),
        'ARGUMENTS_INVALID',
      );
      return route.endpoint.call(route.upstream.name, params.arguments || {}, route.schema, signal);
    }
    throw new RpcError(-32601, 'Method not found.');
  }
  close() {
    this.closed = true;
    for (const endpoint of this.endpoints) endpoint.close();
  }
}
module.exports = {
  Connector,
  Endpoint,
  RpcError,
  SETUP_TIMEOUT_MS,
  ConnectorError,
  readProfiles,
  toolError,
  transportCode,
  transportDetail,
  probeWorthy,
  rememberProfiles,
  MESSAGE_LIMIT,
  VERSION,
  PROTOCOL,
};
