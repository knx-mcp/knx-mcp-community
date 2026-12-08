/**
 * KNX-MCP
 * Creates isolated HTTP or HTTPS transports for validated connections.
 * No redirects, automatic TLS downgrade, trust-store writes or proxy discovery.
 * Certificates are checked after the handshake and before any HTTP byte is sent;
 * accepting an unverified one is an explicit user setting (1.0.7).
 *
 * Copyright (c) 2026 Gerald Docenko
 * SPDX-License-Identifier: MIT
 */
'use strict';

const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const net = require('node:net');
const { ConnectorError, requireValue, hash } = require('./connection-settings');

/** Read host trust only for manual HTTPS; never add it to a profile's pinned trust. */
function systemAuthorities() {
  requireValue(typeof tls.getCACertificates === 'function', 'SYSTEM_TRUST_API_UNAVAILABLE');
  try {
    return [...new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')])];
  } catch {
    throw new ConnectorError('SYSTEM_TRUST_UNAVAILABLE');
  }
}

// Only fixed-format fields of the certificate the server showed: public data that
// tells an intercepted connection (another issuer, another fingerprint) apart.
function certificateSummary(certificate) {
  if (!certificate || !certificate.raw) return null;
  const text = (value) =>
    typeof value === 'string' && value ? value.replace(/[^\x20-\x7e]/g, '?').slice(0, 128) : null;
  return {
    subject: text(certificate.subject?.CN),
    issuer: text(certificate.issuer?.CN) || text(certificate.issuer?.O),
    sha256: hash(certificate.raw).toUpperCase(),
    valid_to: text(certificate.valid_to),
  };
}

function errorCode(value, fallback) {
  const code = typeof value === 'string' ? value : value?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : fallback;
}

/**
 * Check the certificate after the handshake, before the socket reaches HTTP:
 * nothing - not even the access key - is written until this has decided.
 * A profile pins its exact certificate (SHA-256), so the chain does not count
 * there; this no longer depends on how a Node build treats a self-signed
 * certificate as its own issuer (allowPartialTrustChain). Since 1.0.7.
 */
function verifyPeer(socket, host, profile, checkServerIdentity) {
  const certificate = socket.getPeerCertificate(false);
  if (!certificate || !certificate.raw) return 'CERTIFICATE_MISSING';
  if (profile.trust === 'profile') {
    const now = Date.now();
    const from = Date.parse(certificate.valid_from),
      to = Date.parse(certificate.valid_to);
    if (Number.isFinite(from) && now < from) return 'CERT_NOT_YET_VALID';
    if (Number.isFinite(to) && now > to) return 'CERT_HAS_EXPIRED';
  } else if (!socket.authorized) {
    return errorCode(socket.authorizationError, 'CERTIFICATE_UNTRUSTED');
  }
  const identity = checkServerIdentity(host, certificate);
  return identity ? errorCode(identity, 'SERVER_IDENTITY_CHANGED') : null;
}

function handshakeAbort(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (code === 'ECONNRESET' || code === 'EPROTO') return code;
  return /^ERR_SSL_[A-Z0-9_]{1,60}$/.test(code) ? code : null;
}

class VerifiedAgent extends https.Agent {
  constructor(options, profile, policy) {
    super(options);
    this.profile = profile;
    this.policy = policy;
  }
  createConnection(options, callback) {
    const host = options.host || this.profile.url.hostname;
    const name = host.replace(/^\[|\]$/g, '');
    let done = false;
    const socket = tls.connect({
      host: name,
      port: options.port,
      servername: net.isIP(name) ? undefined : name,
      minVersion: this.options.minVersion,
      ca: this.options.ca,
      allowPartialTrustChain: this.options.allowPartialTrustChain,
      // Decided below, before the socket is handed to HTTP.
      rejectUnauthorized: false,
    });
    const fail = (error) => {
      if (done) return;
      done = true;
      socket.destroy();
      callback(error);
    };
    // TCP connected, then the server ended the TLS setup before any certificate
    // arrived - typically a server certificate whose private key the server cannot
    // use (KNX-MCP: SEC_E_UNKNOWN_CREDENTIALS). Reported before the error (1.0.8).
    let connected = false;
    socket.once('connect', () => {
      connected = true;
    });
    socket.once('error', (error) => {
      if (!done && connected && handshakeAbort(error)) {
        try {
          this.policy.onHandshakeAborted?.({ code: handshakeAbort(error) });
        } catch {}
      }
      fail(error);
    });
    socket.once('secureConnect', () => {
      if (done) return;
      let code;
      try {
        code = verifyPeer(socket, name, this.profile, this.options.checkServerIdentity);
      } catch {
        code = 'CERTIFICATE_UNTRUSTED';
      }
      const accepted = !code || this.policy.allowUntrusted === true;
      try {
        this.policy.onCertificate?.({
          verified: !code,
          accepted,
          code: code || null,
          presented: certificateSummary(socket.getPeerCertificate(false)),
        });
      } catch {}
      if (!accepted) {
        fail(new ConnectorError(code));
        return;
      }
      done = true;
      socket.removeListener('error', fail);
      callback(null, socket);
    });
    return undefined;
  }
}

function createTransport(profile, policy = {}) {
  const common = { keepAlive: false, maxSockets: 2 };
  if (profile.trust === 'http') {
    requireValue(profile.url.protocol === 'http:', 'TRANSPORT_POLICY_MISMATCH');
    return { client: http, agent: new http.Agent(common) };
  }
  requireValue(profile.url.protocol === 'https:', 'HTTPS_MCP_ENDPOINT_REQUIRED');
  if (profile.trust === 'system') {
    return {
      client: https,
      agent: new VerifiedAgent(
        {
          ...common,
          minVersion: 'TLSv1.2',
          rejectUnauthorized: true,
          ca: systemAuthorities(),
          allowPartialTrustChain: true,
          checkServerIdentity: tls.checkServerIdentity,
        },
        profile,
        policy,
      ),
    };
  }
  requireValue(
    profile.trust === 'profile' && profile.pem && profile.fingerprint,
    'PROFILE_TRUST_REQUIRED',
  );
  return {
    client: https,
    agent: new VerifiedAgent(
      {
        ...common,
        minVersion: 'TLSv1.2',
        rejectUnauthorized: true,
        ca: profile.pem,
        allowPartialTrustChain: true,
        checkServerIdentity(host, certificate) {
          const error = tls.checkServerIdentity(host, certificate);
          if (error) return error;
          if (!certificate.raw || hash(certificate.raw).toUpperCase() !== profile.fingerprint) {
            return new ConnectorError('SERVER_IDENTITY_CHANGED');
          }
          return undefined;
        },
      },
      profile,
      policy,
    ),
  };
}

module.exports = { createTransport, systemAuthorities, certificateSummary };
