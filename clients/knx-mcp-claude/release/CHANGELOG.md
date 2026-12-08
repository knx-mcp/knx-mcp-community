# KNX-MCP for Claude Desktop — release notes

## 1.0.9 — A replaced profile file is used

- A profile exported again to the same file is used after the restart instead of
  being refused. `knx_connections` reports the change once (`profile_change`
  with the previous and the new address and certificate), so the agent can tell
  the user. A new filename is no longer needed.

Works with every ETS App version from the compatibility baseline 1.2.0.4 on.

## 1.0.8 — A server certificate without a usable key is recognised

- When the server ends the TLS setup before it shows a certificate,
  `knx_connections` says so (`tls_handshake_aborted`) and points to the
  certificate selected in KNX-MCP, especially its private key. Newer KNX-MCP
  versions show the same case in the panel as "HTTPS cannot be set up".
- The port check (`tcp_probe`) runs only where it can tell something new - not
  after a refused connection or a reset during the TLS setup.

Works with every ETS App version from the compatibility baseline 1.2.0.4 on.

## 1.0.7 — Clearer connection diagnostics and automatic reconnection

- A target that is offline is tried again by itself: after 5, 15 and 30 seconds,
  then every minute, and at once when `knx_connections` is called. Starting
  Claude before ETS, or opening the project later, no longer needs a manual
  refresh or a restart of Claude.
- `knx_connections` explains a failure better: `transport_detail` names the
  system code behind a general network failure (for example EACCES when security
  software or a firewall blocks Claude), and `tcp_probe` shows whether the port
  accepts connections at all.
- For HTTPS, `knx_connections` shows the certificate the server presented
  (subject, issuer, SHA-256, validity) and, for a profile, the expected one. A
  certificate replaced by security software that inspects HTTPS is recognisable
  at once.
- The certificate of a profile is checked against its exact SHA-256 before any
  data is sent. The connection no longer depends on how the Node.js runtime in
  Claude treats a self-signed certificate.
- New setting **Accept HTTPS certificates that cannot be verified**, off by
  default, for networks where security software inspects HTTPS. The connection
  stays encrypted but is not verified; every tool of such a connection says
  certificate not verified, and `knx_connections` gives a warning with the
  certificate that was shown.

Works with every ETS App version from the compatibility baseline 1.2.0.4 on.

## 1.0.6 — Current tools after an ETS restart

- When ETS restarted with a new KNX-MCP build while Claude kept running, the
  connection went on with the version, instructions and tool list it had seen
  first. The first answer in which the ETS App reports a restart now leads to a
  fresh connection: version, instructions and tools are current again, and the
  previous session is released instead of holding a client slot until it expires.
- `knx_refresh_connections` now initializes connected targets again instead of
  only reloading their tool list.
- Both keep the recheck before changes: list the projects and read the affected
  objects with the current project key. The App's own restart notice counts, so
  no second notice follows.
- Whether Claude shows new tools in a running conversation is up to Claude; if a
  new tool or parameter does not appear, start a new conversation.

Works with every ETS App version from the compatibility baseline 1.2.0.4 on.

## 1.0.5 — Smoother recheck after an ETS restart

- After ETS or its KNX-MCP server restarted, the first change was always refused
  once, even when the current project list and the project had already been read
  again. A recheck made after the restart notice now counts at once. Calls that
  were already on their way when the notice arrived still do not count, and
  modifying operations with uncertain outcomes are still never repeated.
- The restart notice no longer hides the answer it comes with: when the ETS App
  sends structured data only, the data is shown as text next to the notice.
- The notice says exactly what to do: list the projects, then read the affected
  objects again with the current project key.

Works with every ETS App version from the compatibility baseline 1.2.0.4 on.

## 1.0.4 — Initial release

KNX-MCP connects Claude Desktop on Windows to named ETS5/ETS6 endpoints. The
ETS App compatibility baseline is KNX-MCP 1.2.0.4; client and App versions are
independent. Install the ETS App separately through MyKNX.

### Included

- Up to 32 exported HTTPS connection profiles and two optional named manual
  connections. Profiles include an access key and a public certificate.
- Independent endpoint sessions, credentials, certificate trust and request queues.
  Offline targets never redirect calls to another location.
- Readable connection-specific tool names and titles. The current ETS server
  supplies the tool catalog, input schemas and project operations.
- Responsive local initialization, bounded initial catalog discovery and
  notifications for later catalog changes.
- Connection status, server/client version details, process correlation and
  separate setup, transport and operation error reporting without credentials.
- Controlled session recovery, project rechecks before changes and no automatic
  replay of modifying operations with uncertain outcomes.
- Setup fields and complete user guides in English, German, French, Czech,
  Italian and Russian.
- Readable client sources, MIT licensing for client code and text, separate
  branding terms, reproducible builds and SHA256 checksums.

### Installation and operation

Use the [installation guide](../README.md). After installation or configuration
changes, fully quit and restart Claude and open a new chat. Check `knx_connections`
and actually request the current project list for each intended endpoint before
making changes. Keep connection profiles private; their access keys are plaintext.

The first tool list waits up to one shared second for catalogs already loading.
A host that ignores later catalog changes can require a full reconnection once a
late endpoint is available. Configuration-confirmation windows are rendered by the
host; visible directional-character labels are covered in
[Troubleshooting](../TROUBLESHOOTING.md), not fixed by rewriting profile paths.

ETS permissions and confirmations remain in force. Tool results may be processed
by the AI host; see [Privacy](../PRIVACY.md) and [Security](../SECURITY.md).
