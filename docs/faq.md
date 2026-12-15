# KNX-MCP Community FAQ

Applies to **KNX-MCP 1.2.2.0 (Release 4)** for **ETS5 5.7 or later and ETS6**. The documentation shipped with your installed app remains authoritative for your version.

## Where can I get KNX-MCP?

Get the ETS App through the [KNX Online Shop (MyKNX)](https://my.knx.org/shop?action=search&search=KNX-MCP). This is a **shop search link**, not a direct product download. KNX-MCP is **currently** available free of charge; the availability and price can change. See [Getting started](getting-started.md) after installation.

## How do I activate KNX-MCP for a project?

Open the project in ETS and open the KNX-MCP panel. New projects start with the project MCP stopped. Choose **Start project MCP** in the panel or ETS toolbar. Then use **Server settings → Client configuration** to obtain the configuration for your MCP client. Do not share the displayed access key.

## What are the default MCP endpoints?

| ETS version | Local endpoint |
|---|---|
| ETS6 | `http://127.0.0.1:51900/mcp` |
| ETS5 | `http://127.0.0.1:51950/mcp` |

These are defaults, not fixed addresses: the port can be changed in Server settings. See [Getting started](getting-started.md) for connection examples.

## Which AI clients are supported?

KNX-MCP exposes an MCP endpoint using **Streamable HTTP**. MCP clients that support this transport can connect directly; clients requiring a local stdio process can use a suitable bridge. Client capabilities and configuration formats differ. Use the configuration shown inside KNX-MCP for your setup rather than assuming that every edition of a named AI product accepts the same connection settings.

From **1.2.2.0 (Release 4)** KNX-MCP understands the MCP versions 2024-11-05, 2025-03-26, 2025-06-18 and 2025-11-25 as well as the stateless 2026-07-28, and answers in the version the client asks for.

## Can I use local models with a small context?

Yes. From **1.2.2.0** a client can choose a smaller tool profile in its address — `compact` (all tools with shorter descriptions) or `core` (selected reading tools), e.g. `http://127.0.0.1:51900/mcp?tools=core` — and narrow it with `groups=`, `add=` and `remove=`. The default profile is set in **Server settings**; permissions stay as set in the Tools tab. This helps local models, e.g. in Open WebUI, that have little room for the full tool list.

## Which languages does KNX-MCP support?

The panel is available in **English, German, Czech, French, Italian, Russian** and, from 1.2.2.0, **Simplified Chinese**. The help is available in the first six; with Simplified Chinese it is shown in English.

## Do I need additional skills or prompts?

**No.** KNX-MCP exposes its MCP tools and descriptions directly. Optional [community skills](../skills/README.md) provide repeatable workflows; they are not required for basic use and cannot override ETS or KNX-MCP permissions.

## Does KNX-MCP run on Windows 11 with Smart App Control?

Yes. From **Release 3 (1.2.1.0)** the KNX-MCP program files are signed through Microsoft, so Windows 11 loads them with **Smart App Control** switched on. Earlier versions are not code-signed; with Smart App Control switched on, install 1.2.1.0 or later. If an earlier installation attempt left the folder `M037B-A02D7` and the file `M037B-A02D7.signature` behind in `C:\ProgramData\KNX\ETS6\Apps\AddIns` (ETS5: `…\ETS5\Apps\AddIns`), close ETS completely, delete both and install the app again.

**ETS5:** when an app is installed, ETS5 checks its signature with a library of its own. On some Windows 11 systems with Smart App Control switched on, Windows does not load this library, and ETS5 reports that an application control policy blocked `Knx.AppCertification.Signing`. This affects the installation of ETS Apps in ETS5 in general, not KNX-MCP alone. Switch Smart App Control off for the installation (Windows Security → App & browser control → Smart App Control), or use ETS6, where the installation works with Smart App Control switched on.

## Why does my AI client not see the project?

Check that ETS is running with the project open, **the project MCP is started**, the configured endpoint and port match your ETS instance, and the client uses the current access key. Also check the client’s transport/bridge configuration and local firewall. See the [troubleshooting section](getting-started.md#9-troubleshooting).

## Can one client work with several open ETS projects?

Yes. KNX-MCP can expose several enabled projects through one endpoint. Project-specific operations must identify the intended project when several are available. A project that is open in ETS but whose project MCP is stopped is not accessible through MCP. Several MCP clients may also connect at once.

## Can KNX-MCP change my project or send KNX telegrams?

Depending on permissions, yes. For each tool KNX-MCP provides **Allowed**, **Confirmation required** and **Blocked** settings. **Read-only** mode prevents project changes and bus writes regardless of individual tool settings. Changes to the ETS project are recorded as named ETS undo steps, but ETS undo should **not** be treated as a way to reverse physical bus actions. Sending telegram values requires confirmation by default for every send; device programming is blocked by default.

Start with an optional [read-only project overview](../skills/project-overview-read-only.md).

## Is the connection encrypted?

From **1.2.0.4 (Release 2)**, yes, if you enable it: KNX-MCP offers **HTTPS directly in the app** — with an own certificate created on request or an existing one from the Windows certificate store. The private key stays on the computer, and the access key remains mandatory. The access key is sent as `Authorization: Bearer`. See [HTTPS and network access](getting-started.md#8-https-and-network-access).

## Is it safe to enable access from another computer?

The MCP endpoint is local-only by default. Optional network access uses **plain HTTP** unless **HTTPS** is enabled in the app (from 1.2.0.4). Use only a trusted network or VPN, protect the configured access key and do **not** expose this endpoint directly to the public internet.

## Are my ETS project data sent to a KNX-MCP cloud service?

KNX-MCP operates in ETS and does not route project data through a publisher-operated cloud service. The **MCP client and AI provider you choose** may process the data they receive under their own terms and privacy policies. Avoid sharing customer-specific data unnecessarily.

## Why are sender addresses missing in ETS5 telegrams?

In ETS5, telegrams captured directly by KNX-MCP do not contain the sender address. When sender information is needed, use the ETS group monitor with **KNX-MCP as the decoding app**. This is a documented limitation, not necessarily a client connection problem.

## Is KNX-MCP open source?

The KNX-MCP **application source code is not published in this community repository**. It contains documentation, support information, examples and reusable skills. The application is distributed under its End User License Agreement in MyKNX.

## Where should I ask for help or report an issue?

Use [GitHub Discussions](https://github.com/knx-mcp/knx-mcp-community/discussions) for setup questions and workflows, and [GitHub Issues](https://github.com/knx-mcp/knx-mcp-community/issues) for reproducible bugs. Report vulnerabilities **privately** following the [security policy](../SECURITY.md); never publish access keys, KNX Secure keys, customer projects or identifiable customer data. See [Support](../SUPPORT.md).
