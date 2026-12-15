# KNX-MCP Community – Deutsch

**KNX-MCP** ist eine ETS-App, die das geöffnete ETS-Projekt über das Model Context Protocol (MCP) mit MCP-fähigen KI-Assistenten verbindet.

> **Neu in Release 4 (1.2.2.0): neuere MCP-Clients und lokale Modelle.** Unterstützung für MCP 2025-11-25 und das zustandslose MCP 2026-07-28, Werkzeugprofile für lokale Modelle, Parameteränderungen, die Verknüpfungen und Werte behalten, ein Gerät wie ein anderes einstellen, weitere DALI-Gateways, eine Bus-Historie, zweistufige Gruppenadressen und **vereinfachtes Chinesisch** im Panel. [Release Notes (Englisch)](release-notes/1.2.2.0.md)

> **KNX-MCP für Claude Desktop 1.0.9.** Eine Erweiterung für Claude Desktop, die eine oder mehrere ETS5-/ETS6-Instanzen über exportierte HTTPS-Verbindungsprofile anbindet – ohne `mcp-remote`-Konfiguration. 1.0.9 versucht nicht erreichbare Ziele selbst erneut und prüft das HTTPS-Zertifikat, bevor Daten gesendet werden. [Download](https://github.com/knx-mcp/knx-mcp-community/releases/tag/claude-v1.0.9) · [Anleitung](../clients/knx-mcp-claude/README.de.md)

Aktuelle Version: **1.2.2.0 · Release 4**  
Unterstützt: **ETS5 ab 5.7 und ETS6**  
Bezug: derzeit **kostenlos** über den KNX Online Shop.

## Wofür ist dieses Repository gedacht?

- Fragen und Antworten
- Einrichtungs- und Praxisbeispiele
- Fehlermeldungen
- Funktionswünsche
- wiederverwendbare Skills und Prompts
- Versionshinweise

Der Quellcode der KNX-MCP-App ist **nicht** Bestandteil dieses öffentlichen Repositories. Die Claude-Desktop-Erweiterung liegt dagegen quelloffen unter MIT-Lizenz in [`clients/knx-mcp-claude`](../clients/knx-mcp-claude/README.de.md).

## Kontrolle und Sicherheit

KNX-MCP kennt je Werkzeug drei Freigabestufen: **erlaubt**, **Bestätigung erforderlich** und **gesperrt**. Zusätzlich gibt es einen Nur-Lesen-Modus je Projekt. Projektänderungen erscheinen als benannte Rückgängig-Schritte in ETS; Geräteprogrammierung ist standardmäßig gesperrt.

Der MCP-Endpunkt ist standardmäßig nur lokal auf dem ETS-Rechner erreichbar. KNX-MCP betreibt keinen zentralen Cloud-Dienst, über den Projektdaten laufen. Welcher KI-Anbieter Daten verarbeitet, hängt vom verbundenen MCP-Client ab.

## Wohin mit welchem Thema?

- allgemeine Fragen / Workflows → **Discussions**
- reproduzierbarer Fehler → **Issues / Bug report**
- Idee / Erweiterungswunsch → **Discussions** oder **Feature request**
- Sicherheitsproblem → **nicht öffentlich**, siehe `SECURITY.md`
- vertrauliche oder geschäftliche Anfrage → `support@knx-mcp.com`

Bitte keine KNX-Projektdateien, Kundendaten, Passwörter, Zugangsschlüssel oder KNX-Secure-Schlüssel öffentlich hochladen.
## Weitere Anleitungen

- [Installation und Verbindung (Englisch)](getting-started.md)
- [KNX-MCP für Claude Desktop](../clients/knx-mcp-claude/README.de.md)
- [Häufige Fragen / FAQ (Englisch)](faq.md)
- [KNX-MCP Skills und Praxisabläufe (Englisch)](../skills/README.md)
- [Projektübersicht nur lesend (Englisch)](../skills/project-overview-read-only.md)

Skills sind **optional** und ersetzen keine KNX-MCP-Freigaben.
