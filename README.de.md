# BHGBrain

Persistentes, vektorbasiertes Gedächtnis für MCP-Clients (Claude, Codex, OpenClaw usw.).

BHGBrain speichert Erinnerungen in SQLite (Metadaten + Volltextsuche) und Qdrant (semantische Vektoren) und stellt sie über das Model Context Protocol (MCP) per stdio bereit, ergänzt um eine REST-API über HTTP. Es ist darauf ausgelegt, KI-Agenten ein dauerhaftes, durchsuchbares Zweitgehirn zu geben, das sitzungsübergreifend bestehen bleibt – mit vollständiger Lebenszyklusverwaltung, automatischer Deduplizierung, gestufter Aufbewahrung und Hybridsuche.

---

## Inhaltsverzeichnis

1. [Überblick & Architektur](#überblick--architektur)
2. [Voraussetzungen](#voraussetzungen)
3. [Qdrant-Einrichtung](#qdrant-einrichtung)
4. [Installation](#installation)
5. [Konfiguration](#konfiguration)
6. [Umgebungsvariablen](#umgebungsvariablen)
7. [Server starten](#server-starten)
8. [MCP-Client-Konfiguration](#mcp-client-konfiguration)
9. [Multi-Device-Speicher](#multi-device-speicher)
   - [Funktionsweise](#funktionsweise)
   - [Geräteidentitätsauflösung](#geräteidentitätsauflösung)
   - [Gemeinsames Qdrant, lokales SQLite](#gemeinsames-qdrant-lokales-sqlite)
   - [Reparatur und Wiederherstellung](#reparatur-und-wiederherstellung)
   - [Migration des Einbettungsmodells](#migration-des-einbettungsmodells)
10. [Speicherverwaltung](#speicherverwaltung)
    - [Speicher-Datenmodell](#speicher-datenmodell)
    - [Speichertypen](#speichertypen)
    - [Namensräume und Sammlungen](#namensräume-und-sammlungen)
    - [Aufbewahrungsstufen](#aufbewahrungsstufen)
    - [Stufenlebenszyklus – Zuweisung, Beförderung, Gleitendes Fenster](#stufenlebenszyklus--zuweisung-beförderung-gleitendes-fenster)
    - [Deduplizierung](#deduplizierung)
    - [Automatisches Taggen](#automatisches-taggen)
    - [Inhaltsherkunft](#inhaltsherkunft)
    - [Inhaltsnormalisierung](#inhaltsnormalisierung)
    - [Wichtigkeitsbewertung](#wichtigkeitsbewertung)
    - [Kategorien – Persistente Richtlinien-Slots](#kategorien--persistente-richtlinien-slots)
    - [Verfall, Bereinigung und Archivierung](#verfall-bereinigung-und-archivierung)
    - [Gedächtnis-Destillation](#gedächtnis-destillation)
    - [Warnungen vor Ablauf](#warnungen-vor-ablauf)
    - [Ressourcenlimits und Kapazitätsbudgets](#ressourcenlimits-und-kapazitätsbudgets)
11. [Suche](#suche)
    - [Semantische Suche](#semantische-suche)
    - [Volltextsuche](#volltextsuche)
    - [Hybridsuche](#hybridsuche)
    - [Recall vs. Search – Unterschiede](#recall-vs-search--unterschiede)
    - [Filterung](#filterung)
    - [Score-Schwellenwerte und Stufenverstärkungen](#score-schwellenwerte-und-stufenverstärkungen)
12. [Sicherung & Wiederherstellung](#sicherung--wiederherstellung)
13. [Gesundheitszustand & Metriken](#gesundheitszustand--metriken)
14. [Sicherheit](#sicherheit)
15. [MCP-Ressourcen](#mcp-ressourcen)
16. [MCP-Prompts](#mcp-prompts)
17. [Onboarding](#onboarding)
18. [CLI-Referenz](#cli-referenz)
19. [MCP-Tools-Referenz](#mcp-tools-referenz)
20. [Docker](#docker)
21. [Upgrade](#upgrade)
22. [Verhaltenshinweise](#verhaltenshinweise)

---

## Überblick & Architektur

BHGBrain ist ein persistenter Speicherserver, der auf dem Model Context Protocol aufbaut. Er speichert alles, was KI-Agenten sitzungsübergreifend lernen, entscheiden und beobachten – und macht dieses Wissen per semantischem Recall, Volltextsuche und eingebettetem Kontext verfügbar.

### Dual-Store-Architektur

```mermaid
graph TD
    subgraph Client["MCP Client<br/><i>Claude Desktop / OpenClaw / Codex</i>"]
    end

    Client -->|"MCP (stdio) or REST (HTTP)"| Server

    subgraph Server["BHGBrain Server"]
        WP["Write Pipeline"]
        SS["Search Service"]
        RH["Resource Handler<br/><i>memory:// URIs</i>"]

        subgraph Storage["Storage Manager"]
            subgraph SQLite["SQLite (node:sqlite)"]
                S1["metadata"]
                S2["fulltext (FTS)"]
                S3["categories"]
                S4["audit log"]
                S5["revisions"]
                S6["archive"]
            end
            subgraph Qdrant["Qdrant (vector store)"]
                Q1["embeddings (1536d)"]
                Q2["cosine similarity"]
                Q3["payload indexes"]
            end
        end

        WP --> Storage
        SS --> Storage
        RH --> Storage
    end

    Server -.->|"embed content"| OpenAI["OpenAI Embedding API<br/><i>text-embedding-3-small</i>"]

    classDef client fill:#4a90d9,stroke:#2c5f8a,color:#fff
    classDef server fill:#f0f4f8,stroke:#4a90d9,color:#333
    classDef component fill:#5ba85b,stroke:#3d7a3d,color:#fff
    classDef sqlite fill:#e8a838,stroke:#b8841c,color:#fff
    classDef qdrant fill:#d94a6e,stroke:#a83050,color:#fff
    classDef external fill:#8b5cf6,stroke:#6d3fc4,color:#fff

    class Client client
    class WP,SS,RH component
    class S1,S2,S3,S4,S5,S6 sqlite
    class Q1,Q2,Q3 qdrant
    class OpenAI external
```

- **SQLite** (über das native `DatabaseSync` von `node:sqlite`, WAL-journalgeführt mit Persistenz auf Commit-Ebene) ist das **System of Record** für alle Speicher-Metadaten, den Volltextsuchindex, Kategorien, das Audit-Protokoll, den Revisionsverlauf und Archivdatensätze.
- **Qdrant** enthält semantische Vektoreinbettungen für die Ähnlichkeitssuche. Qdrant wird stets nach einem erfolgreichen SQLite-Schreibvorgang beschrieben; Fehler werden über das Flag `vector_synced` verfolgt und im Health-Endpunkt angezeigt.
- **OpenAI text-embedding-3-small** (Standard, konfigurierbar) erzeugt 1536-dimensionale Einbettungen für jede Erinnerung.
- **Atomare Schreibvorgänge** stellen sicher, dass Datenbankdateien niemals teilweise geschrieben werden – alle Festplatten-I/O-Vorgänge nutzen das Prinzip Schreiben-in-Temp-dann-Umbenennen.
- **Verzögerter Flush** bündelt Metadaten-Updates zum Zugriffsverhalten (bis zu 5 Sekunden), um pro Anfrage ausgelöste Datenbank-Flushes auf leselastigen Pfaden zu vermeiden.

---

## Voraussetzungen

| Anforderung | Version | Hinweise |
|---|---|---|
| Node.js | ≥ 22.0.0 | LTS empfohlen |
| Qdrant | ≥ 1.10 | Muss vor dem Start von BHGBrain laufen. Der mitgelieferte Client (`@qdrant/js-client-rest` `~1.19.0`) ruft die in Qdrant 1.10 eingeführte `query`-API auf; ältere Server schlagen bei der semantischen Suche fehl. |
| OpenAI API-Schlüssel | — | Für Einbettungen (`text-embedding-3-small` standardmäßig). Der Server startet im Degraded-Modus, wenn er fehlt. |

---

## Qdrant-Einrichtung

BHGBrain **erfordert eine externe Qdrant-Instanz**. Auch im Standard-`embedded`-Modus verbindet sich der Server mit `http://localhost:6333` – es ist kein gebündeltes Qdrant-Binary enthalten. Sie müssen es selbst betreiben.

### Option A: Docker (empfohlen)

```bash
# Nur Loopback: Qdrant hat keine eigene Authentifizierung, daher würde eine
# Bindung an alle Schnittstellen (-p 6333:6333) Ihre gespeicherten
# Vektoren/Payloads für das gesamte LAN freigeben. Nur hinter Ihrem eigenen
# authentifizierten Reverse-Proxy/Ihrer eigenen Firewall erweitern.
docker run -d \
  --name qdrant \
  --restart unless-stopped \
  -p 127.0.0.1:6333:6333 \
  -v qdrant_storage:/qdrant/storage \
  qdrant/qdrant
```

Prüfen, ob Qdrant läuft:

```bash
curl http://localhost:6333/health
# → {"title":"qdrant - vector search engine","version":"..."}
```

### Option B: Docker Compose

```yaml
services:
  qdrant:
    image: qdrant/qdrant
    restart: unless-stopped
    # Nur Loopback: Qdrant hat keine eigene Authentifizierung, daher würde eine
    # Bindung an alle Schnittstellen Ihre gespeicherten Vektoren/Payloads für
    # das gesamte LAN freigeben. Nur hinter Ihrem eigenen authentifizierten
    # Reverse-Proxy/Ihrer eigenen Firewall erweitern.
    ports:
      - "127.0.0.1:6333:6333"
    volumes:
      - qdrant_storage:/qdrant/storage

volumes:
  qdrant_storage:
```

### Option C: Natives Binary

Herunterladen von [https://github.com/qdrant/qdrant/releases](https://github.com/qdrant/qdrant/releases) und ausführen:

```bash
./qdrant
```

### Option D: Qdrant Cloud (externer Modus)

Setzen Sie `qdrant.mode` in Ihrer Konfiguration auf `external` und verweisen Sie `external_url` auf die URL Ihres Cloud-Clusters. Setzen Sie `qdrant.api_key_env` auf den Namen der Umgebungsvariable, die Ihren Qdrant API-Schlüssel enthält.

```jsonc
{
  "qdrant": {
    "mode": "external",
    "external_url": "https://your-cluster.cloud.qdrant.io",
    "api_key_env": "QDRANT_API_KEY"
  }
}
```

Für Azure ist `embedding.model` der stromabwärts gesendete Deployment-Name, nicht die öffentliche Modellfamilien-Bezeichnung. Standardmäßig werden die Azure-Anmeldedaten beim Start einmalig aus `AZURE_FOUNDRY_API_KEY` geladen; eine Rotation dieses Geheimnisses erfordert einen Neustart oder ein explizites Neuladen der Konfiguration. Alternativ kann `embedding.azure.auth` auf `"entra"` gesetzt werden, um Foundry mit einem Microsoft-Entra-Token einer Managed Identity aufzurufen — dann wird kein API-Schlüssel gespeichert oder gelesen (siehe [Azure Entra ID (Managed Identity)](#azure-entra-id-managed-identity) unten).

`embedding.model` MUSS für **beide** Anbieter (`openai` und `azure-foundry`) eines der unterstützten Modelle sein — `text-embedding-ada-002`, `text-embedding-3-small` oder `text-embedding-3-large`. Dies wird beim Start erzwungen: Ein nicht unterstütztes oder falsch geschriebenes Modell (bzw. bei Azure ein Deployment-Name, der zu keiner unterstützten Modellfamilie passt) lässt die Konfigurationsvalidierung sofort mit einer Fehlermeldung fehlschlagen, die die unterstützten Modelle auflistet, statt stillschweigend Vektoren mit falscher Dimensionalität zu erzeugen.

> **Von Grund auf bereitstellen?** Die PowerShell-Skripte in [`scripts/azure/`](./scripts/azure/README.md) richten eine Azure-AI-Foundry-/Azure-OpenAI-Ressource ein, stellen ein Embedding-Modell bereit (mit einem Deployment-Namen, der wie vorgeschrieben dem Modellnamen entspricht) und verdrahten `config.json` + `AZURE_FOUNDRY_API_KEY` von BHGBrain für Sie — ausgehend von nichts weiter als einem Azure-Abonnement.

---

## Installation

```bash
git clone https://github.com/Big-Hat-Group-Inc/BHGBrain.git
cd BHGBrain
npm install
npm run build
```

Zur globalen Installation als CLI:

```bash
npm install -g .
bhgbrain --help
```

---

## Konfiguration

BHGBrain ermittelt seine Konfigurationsdatei in dieser Reihenfolge:

1. **`--config=<Pfad>`**, wenn er beim Serverstart angegeben wird (`node dist/index.js --config=/pfad/zur/config.json`).
2. **`$BHGBRAIN_DATA_DIR/config.json`**, wenn die Umgebungsvariable `BHGBRAIN_DATA_DIR` gesetzt ist — in Docker ist das **`/data/config.json`** (beim Host-Bind-Mount des [Azure-VM-Leitfadens](docs/deploy-azure-vm-tailscale.md): `/opt/bhgbrain/data/config.json`).
3. **Plattformstandard**, wenn weder noch gesetzt ist:
   - **Windows:** `%LOCALAPPDATA%\BHGBrain\config.json`
   - **Linux/macOS:** `~/.bhgbrain/config.json`

Die Datei wird beim ersten Start automatisch mit allen Standardwerten erstellt. Bearbeiten Sie sie, um das Verhalten anzupassen, und starten Sie den Prozess neu: Server und CLI lesen dieselbe Datei, in die sie schreiben, sodass Änderungen an `$BHGBRAIN_DATA_DIR/config.json` in einem Container (oder überall dort, wo `BHGBRAIN_DATA_DIR` gesetzt ist) nach einem Neustart wirksam werden. Bei Verwendung von `--config=<Pfad>` schreibt der Server niemals eine zweite `config.json` in das Datenverzeichnis; befindet sich diese Datei auf einem schreibgeschützten Mount, bleibt die `device.id`-Auflösung im Speicher und der Start protokolliert `config_write_skipped`.

Um zu prüfen, welche Datei ein laufender Server geladen hat und welche Embedding-Einstellungen wirksam wurden, sehen Sie sich das `startup`-Logereignis an (`config_path`, `embedding_provider`, `embedding_model`, `embedding_dimensions`):

```bash
docker compose logs bhgbrain | grep '"event":"startup"'
```

### Vollständige Konfigurationsreferenz

```jsonc
{
  // Datenverzeichnis (absoluter Pfad). Standardmäßig plattformspezifischer Ort.
  "data_dir": null,

  // Geräteidentität für Multi-Device-Setups (siehe Abschnitt Multi-Device-Speicher)
  "device": {
    // Stabiler Gerätebezeichner. Wird automatisch aus dem Hostnamen generiert, wenn nicht angegeben.
    // Muster: ^[a-zA-Z0-9._-]{1,64}$
    // Kann auch über die Umgebungsvariable BHGBRAIN_DEVICE_ID gesetzt werden.
    "id": null
  },

  // Gemeinsame OpenAI-kompatible Chat-/Embedding-Anfragegrenze: eine Basis-URL
  // und ein Retry-Regelwerk, über die jedes migrierte Feature (Extraktion,
  // Reranking, Zusammenfassung, Query-Expansion, Widerspruchserkennung,
  // Distillation und OpenAI-Embeddings — Azure-Embeddings behalten ihren
  // abgeleiteten ressourcenspezifischen Endpunkt) läuft, statt dass jedes
  // Feature einzeln "https://api.openai.com/v1" und eine eigene Retry-Logik
  // fest codiert. Setzen Sie base_url auf ein validiertes OpenAI-kompatibles
  // Gateway, um alle diese Features gleichzeitig darüber zu leiten. Siehe
  // "Outbound AI Request Policy" weiter unten.
  "llm": {
    "base_url": "https://api.openai.com/v1",
    // Authentifizierung aller Chat-Features gegen base_url:
    // "api-key" (Standard) — jedes Feature löst seine eigene API-Schlüssel-
    //   Umgebungsvariable genau wie in „Umgebungsvariablen" dokumentiert auf.
    // "entra" — jedes Chat-Feature sendet stattdessen ein Microsoft-Entra-Token
    //   der Managed Identity; die feature-spezifischen Schlüsselvariablen werden
    //   nicht gelesen. base_url muss dann auf den /openai/v1-Endpunkt einer
    //   Foundry-Ressource zeigen, und das Modell jedes aktivierten Features muss
    //   ein Deployment-Name sein. Siehe den Abschnitt „entra" und
    //   „Azure Entra ID (Managed Identity)" unten.
    "auth": "api-key",
    "retry": {
      "max_attempts": 3,
      "backoff_ms": 200,
      // Begrenzt sowohl die exponentielle Backoff-Hülle als auch die
      // Retry-After-Vorgabe eines Anbieters.
      "max_backoff_ms": 2000
    }
  },

  // Microsoft-Entra-Authentifizierung (Managed Identity) für Azure AI Foundry —
  // verwendet, wenn embedding.azure.auth oder llm.auth "entra" ist. In diesem
  // Modus wird kein API-Schlüssel gespeichert oder gelesen.
  "entra": {
    // Vom Tokenanbieter der Managed Identity angeforderter Scope. Der Standard
    // wurde gegen den <Ressource>.openai.azure.com-Endpunkt bestätigt (der
    // schlüssellose Leitfaden von Microsoft nennt https://ai.azure.com/.default,
    // der für projektbezogene Foundry-Inferenzendpunkte gilt, nicht für diesen).
    "scope": "https://cognitiveservices.azure.com/.default",
    // Client-ID einer user-assigned Managed Identity; null (Standard) verwendet
    // die system-assigned Identity.
    "client_id": null
  },

  // Konfiguration des Einbettungsanbieters
  "embedding": {
    // Anbieter: "openai" oder "azure-foundry"
    "provider": "openai",
    // Modellname (bei OpenAI) oder Azure-Deployment-Name (bei Azure).
    // Muss eines der unterstützten Modelle sein: "text-embedding-ada-002",
    // "text-embedding-3-small", "text-embedding-3-large". Ein nicht
    // unterstützter Wert führt bei beiden Anbietern beim Start zu einem
    // Konfigurationsfehler.
    "model": "text-embedding-3-small",
    // Vektordimensionen des Modells. Muss mit der Modellausgabe übereinstimmen.
    // WICHTIG: Eine Änderung nach dem Erstellen von Sammlungen erfordert deren Neuerstellung.
    "dimensions": 1536,
    // Anfrage-Timeout in Millisekunden
    "request_timeout_ms": 30000,
    // Maximale Anzahl Eingaben pro Embedding-Anfrage (Chunking-Schwellenwert).
    // Gilt für beide Anbieter — jede Embedding-Anfrage (auch bei OpenAI) wird
    // in Batches von höchstens dieser Größe aufgeteilt und in der ursprünglichen
    // Reihenfolge wieder zusammengesetzt.
    "max_batch_inputs": 2048,
    // Retry-Konfiguration für vorübergehende Fehler
    "retry": {
      "max_attempts": 3,
      "backoff_ms": 1000,
      // Begrenzt die exponentielle Backoff-Hülle, analog zu llm.retry.max_backoff_ms oben.
      "max_backoff_ms": 10000
    },
    // Jeder Vektor wird beim Schreiben mit einer anbieterqualifizierten Identität
    // (`<provider>/<model>@<dimensions>`) gestempelt. Weicht die vom Store erwartete
    // Identität (beim ersten Schreiben nach dem Start übernommen) von dieser
    // Konfiguration ab — z. B. nach einem Provider- oder Modellwechsel —, degradiert
    // die `embedding`-Health-Komponente, und solange dieses Flag `true` ist, werden
    // vektorproduzierende Schreibvorgänge mit einem Fehler abgelehnt, der auf den
    // Re-Embed-Modus des `repair`-Tools verweist. Nur auf `false` setzen, wenn
    // Schreibvorgänge absichtlich Einbettungsräume mischen sollen. Siehe
    // „Migration des Einbettungsmodells" unten.
    "refuse_writes_on_model_mismatch": true,
    // Name der Umgebungsvariable mit dem OpenAI-API-Schlüssel (bei Azure ignoriert)
    "api_key_env": "OPENAI_API_KEY",
    // Azure-spezifische Konfiguration (erforderlich, wenn provider = "azure-foundry")
    "azure": {
      // Azure-Ressourcenname zur Konstruktion der Endpunkt-URL
      "resource_name": "my-foundry-resource",
      // Name der Umgebungsvariable mit dem Azure-API-Schlüssel (wird bei
      // auth "entra" nicht gelesen)
      "api_key_env": "AZURE_FOUNDRY_API_KEY",
      // Zugangsmodus: "api-key" (Standard) sendet den api-key-Header;
      // "entra" sendet stattdessen ein Bearer-Token der Managed Identity,
      // kein API-Schlüssel erforderlich. Siehe den Abschnitt „entra" oben.
      "auth": "api-key"
    }
  },

  // Qdrant-Verbindungskonfiguration
  "qdrant": {
    // "embedded" = Verbindung zu localhost:6333
    // "external" = Verbindung zu external_url (Qdrant Cloud, Remote-Instanz usw.)
    "mode": "embedded",
    // Wird nur im Embedded-Modus verwendet (derzeit ungenutzt – Qdrant muss extern gestartet werden)
    "embedded_path": "./qdrant",
    // Externe Qdrant-URL (wird verwendet wenn mode = "external")
    "external_url": null,
    // Name der Umgebungsvariable mit dem Qdrant API-Schlüssel (wird verwendet wenn mode = "external")
    "api_key_env": null,
    // Clientseitige (AbortController-basierte) Frist für jeden Qdrant-Aufruf im
    // Anfragepfad, für Cleanup, Scans und administrative Aufrufe — alle über
    // den gemeinsamen Circuit Breaker geleitet. Der Standard des zugrunde
    // liegenden Clients selbst liegt bei 300000 ms.
    "operation_timeout_ms": 10000,
    // Separate, bewusst kürzere Frist, die nur von der Health-Probe verwendet
    // wird (eigene, dedizierte Client-Instanz, nie über den Breaker geleitet).
    // Darf operation_timeout_ms nicht überschreiten.
    "health_timeout_ms": 3000,
    // Grenzen für den Fan-Out einer collectionslosen (namespace-weiten)
    // search/recall-Abfrage über jede Collection im Namespace.
    "fanout": {
      // Zielcollections über dieser Anzahl werden deterministisch gekürzt.
      "max_collections": 25,
      // Wie viele dieser Zielcollections gleichzeitig abgefragt werden.
      "concurrency": 5,
      // Pro-Collection-Ergebnisobergrenze, die nur beim tatsächlichen
      // Fan-Out (mehr als ein Ziel) angewendet wird; eine explizite
      // Ein-Collection-Suche nutzt immer das volle `limit` des Aufrufers.
      "per_target_limit": 50
    }
  },

  // Transport-Konfiguration
  "transport": {
    "http": {
      // HTTP-Transport aktivieren
      "enabled": true,
      // Host zum Binden. Verwenden Sie 127.0.0.1 nur für Loopback (Standard, sicher).
      // Nicht-Loopback erfordert, dass BHGBRAIN_TOKEN gesetzt ist (oder allow_unauthenticated_http).
      "host": "127.0.0.1",
      // Port, auf dem gehört werden soll
      "port": 3721,
      // Name der Umgebungsvariable mit dem Bearer-Token für HTTP-Authentifizierung
      "bearer_token_env": "BHGBRAIN_TOKEN",
      // Socket-Timeouts für den zugrunde liegenden http.Server (ms). Die Standardwerte
      // sind proxy-sicher: Keep-Alive über dem üblichen 60s-Idle-Timeout eines
      // Reverse-Proxys, und Headers-Timeout darüber (Node erfordert
      // headers_timeout_ms > keep_alive_timeout_ms, um ECONNRESET-Race-Conditions
      // zu vermeiden — die Konfigurationsvalidierung lehnt einen Wert ab, der dies nicht erfüllt).
      "keep_alive_timeout_ms": 65000,
      "headers_timeout_ms": 66000,
      // Zeit, die zum vollständigen Empfangen einer Anfrage und Senden der
      // Antwort erlaubt ist; bricht keinen laufenden Tool-Aufruf auf
      // POST /mcp ab.
      "request_timeout_ms": 300000
      // Der frühere Block "mcp_session" (idle_timeout_ms / max_sessions /
      // sweep_interval_ms) wurde zusammen mit der HTTP-MCP-Sitzungsmaschinerie
      // entfernt. Eine Konfigurationsdatei, die ihn noch enthält, lädt
      // weiterhin: Der Block wird ignoriert, und der Server protokolliert
      // genau ein config_deprecated-Ereignis beim Start, wenn ein Wert vom
      // alten Standard abwich.
    },
    "stdio": {
      // MCP stdio-Transport aktivieren
      "enabled": true
    }
  },

  // Standardwerte, die angewendet werden, wenn Aufrufer keine Angaben machen
  "defaults": {
    // Standard-Namensraum für alle Operationen
    "namespace": "global",
    // Standard-Sammlung für alle Operationen
    "collection": "general",
    // Standard-Ergebnislimit für Recall-Operationen
    "recall_limit": 5,
    // Standard-Mindestscore für semantische Ähnlichkeit (0-1) beim Recall
    "min_score": 0.6,
    // Maximale Anzahl automatisch eingebetteter Erinnerungen
    "auto_inject_limit": 10,
    // Maximale Zeichenanzahl in Tool-Antwort-Payloads
    "max_response_chars": 50000,
    // Obergrenze pro Namespace für Erinnerungen mit pinned: true (siehe
    // remember/tag und die memory://inject-Dokumentation)
    "pin_limit_per_namespace": 20
  },

  // Aufbewahrung von Sicherungs*dateien* (getrennt von der Erinnerungs-`retention` unten)
  "backup": {
    "retention": {
      // Höchstens so viele Sicherungen behalten; die ältesten darüber hinaus
      // werden nach jeder erfolgreichen `backup create` entfernt. null deaktiviert diese Grenze.
      "max_count": 30,
      // Sicherungen entfernen, die älter als so viele Tage sind, unabhängig von der Anzahl.
      // null deaktiviert diese Grenze.
      "max_age_days": 90
    }
  },

  // Einstellungen für Aufbewahrung und Lebenszyklus von Erinnerungen
  "retention": {
    // Tage ohne Zugriff, nach denen eine Erinnerung als Stale-Kandidat gilt
    "decay_after_days": 180,
    // Maximale SQLite-Datenbankgröße in Gigabyte, bevor der Gesundheitsstatus auf degraded wechselt
    "max_db_size_gb": 2,
    // Maximale Gesamtanzahl an Erinnerungen, bevor der Gesundheitsstatus auf over-capacity wechselt
    "max_memories": 500000,
    // Prozentsatz von max_memories, ab dem der Gesundheitsstatus auf degraded wechselt
    "warn_at_percent": 80,

    // TTL pro Stufe in Tagen (null = läuft nie ab)
    "tier_ttl": {
      "T0": null,    // Grundlegend: läuft nie ab
      "T1": 365,     // Institutionell: 1 Jahr ohne Zugriff
      "T2": 90,      // Operativ: 90 Tage ohne Zugriff
      "T3": 30       // Transient: 30 Tage ohne Zugriff
    },

    // Kapazitätsbudgets pro Stufe (null = unbegrenzt)
    "tier_budgets": {
      "T0": null,      // Kein Limit für grundlegendes Wissen
      "T1": 100000,    // 100k institutionelle Erinnerungen
      "T2": 200000,    // 200k operative Erinnerungen
      "T3": 200000     // 200k transiente Erinnerungen
    },

    // Zugriffsanzahl, ab der eine Erinnerung automatisch eine Stufe aufsteigt
    "auto_promote_access_threshold": 5,

    // Wenn true, setzt jeder Zugriff die TTL-Uhr zurück (gleitendes Fenster)
    "sliding_window_enabled": true,

    // Wenn true, werden abgelaufene Erinnerungen vor dem Löschen in die Archivtabelle geschrieben
    "archive_before_delete": true,

    // Cron-Zeitplan für den Hintergrund-Bereinigungsauftrag (Standard: täglich 2 Uhr UTC)
    "cleanup_schedule": "0 2 * * *",

    // Wenn true, führt der Serverprozess `cleanup_schedule` automatisch über einen
    // internen Scheduler aus (derselbe Ausführungspfad wie `bhgbrain gc`). Auf false
    // setzen, um sich nur auf manuelle `bhgbrain gc`-Läufe oder einen externen
    // Cron-Trigger zu verlassen.
    "scheduled_cleanup_enabled": true,

    // Tage vor Ablauf, ab denen Erinnerungen als expiring_soon markiert werden
    "pre_expiry_warning_days": 7,

    // Qdrant-Segment-Kompaktierungsschwelle (kompaktieren, wenn dieser Anteil eines Segments gelöscht ist)
    "compaction_deleted_threshold": 0.10,

    // Obergrenzen für die beiden nur-anfügenden Verlaufstabellen (audit_log,
    // memory_revisions), durchgesetzt durch denselben geplanten Cleanup-Lauf
    // (bhgbrain gc / scheduled_cleanup_enabled) wie oben. `null` deaktiviert
    // die jeweilige Bereinigung (bisheriges "für immer behalten"-Verhalten).
    // audit_log_max_entries behält die neuesten N Zeilen nach Zeitstempel;
    // revisions_per_memory_max behält die höchsten N Revisionen pro Erinnerung.
    // Die Standardwerte sind großzügig — ein Store muss wirklich langlebig
    // sein, bevor eine Bereinigung überhaupt eine Zeile entfernt. Ein
    // Trockenlauf (`bhgbrain gc --dry-run`) bereinigt nie.
    "audit_log_max_entries": 50000,
    "revisions_per_memory_max": 20,

    // Geplante Gedächtnis-Destillation: gruppiert verwandte, noch aktive T2/T3-
    // episodische Erinnerungen und verschmilzt jeden qualifizierenden Cluster
    // per LLM-Aufruf zu einer dauerhaften T1-semantischen Erinnerung, wobei die
    // Quellen mit Herkunftsangabe archiviert werden (siehe "Gedächtnis-Destillation"
    // unten). Standardmäßig deaktiviert und ohne konfigurierten Extraktions-
    // API-Schlüssel wirkungslos.
    "distillation": {
      // Hauptschalter. false (Standard): der Scheduler startet nie, und
      // `bhgbrain distill` überspringt jeden Cluster (no_key), sofern kein
      // Extraktions-API-Schlüssel konfiguriert ist.
      "enabled": false,

      // Cron-Zeitplan für den Hintergrund-Destillationsauftrag (UTC). Standard
      // eine Stunde nach cleanup_schedule, damit ein gerade von GC archivierter
      // Bestand nicht gleichzeitig destilliert wird.
      "schedule": "0 3 * * *",

      // Cosinus-Ähnlichkeitsschwelle, ab der zwei T2/T3-episodische Erinnerungen
      // demselben Cluster zugeordnet werden. Bewusst konservativ — eine
      // fehlerhafte Verschmelzung ist nach dem Archivieren der Quellen nicht
      // rückgängig zu machen.
      "similarity_threshold": 0.85,

      // Ein Cluster unterhalb dieser Größe wird nicht destilliert (Signal zu schwach).
      "min_cluster_size": 3,

      // Ein Cluster oberhalb dieser Größe wird deterministisch in Blöcke dieser
      // Größe aufgeteilt, statt als ein übergroßer Cluster destilliert zu werden.
      "max_cluster_size": 20,

      // Obergrenze der pro geplantem Lauf destillierten Cluster (LLM-Aufrufe).
      "max_clusters_per_run": 10,

      // Timeout für den LLM-Aufruf pro Cluster, durchgesetzt über den
      // AbortController der gemeinsamen Anfrageausführung (siehe "Outbound
      // AI Request Policy" weiter unten). Höher als die Standardwerte der
      // günstigen Modelle (pipeline.extraction_timeout_ms/
      // summarization_timeout_ms), da ein Distillation-Prompt den Inhalt
      // eines ganzen Clusters bündelt. Begrenzt die Worst-Case-Latenz der
      // Pro-Cluster-Aufrufe eines geplanten Laufs.
      "llm_timeout_ms": 10000
    }
  },

  // Deduplizierungseinstellungen
  "deduplication": {
    // Semantische Deduplizierung beim Schreiben aktivieren
    "enabled": true,
    // Cosinus-Ähnlichkeitsschwelle, ab der neuer Inhalt als UPDATE eines vorhandenen Inhalts gilt.
    // Stufenspezifische Anpassungen werden zusätzlich angewendet (siehe Abschnitt Deduplizierung unten).
    "similarity_threshold": 0.92,
    // Wie viele der 10 abgerufenen Ähnlichkeitskandidaten der Klassifikator für die
    // Korroboration prüft (1-10; NOOP/DELETE/direktes UPDATE verwenden immer nur den nächsten).
    "candidate_window": 5,
    // Unabhängiger Ausschalter für den unten beschriebenen Korroborationspfad; false stellt
    // die Klassifikation vor der Erweiterung (nur einzelner Kandidat) wieder her,
    // unabhängig von den anderen drei Einstellungen hier.
    "corroboration_enabled": true,
    // Mindestanzahl der Fensterkandidaten (einschließlich des nächsten), die innerhalb von
    // corroboration_margin des Update-Schwellenwerts liegen müssen, um ADD zu UPDATE zu eskalieren.
    "corroboration_count": 2,
    // Wie weit ein Kandidat unter dem Update-Schwellenwert liegen darf und trotzdem
    // zur Korroboration zählt.
    "corroboration_margin": 0.03
  },

  // Suchkonfiguration
  "search": {
    // Aktive Ergebnisse nutzen das vom Aufrufer angegebene Limit. Wenn
    // include_archived true ist, werden passende Archiv-Zusammenfassungen
    // zusätzlich bis zu dieser separaten Obergrenze angehängt.
    "archive_result_limit": 5,
    // Gewichtungen für Reciprocal Rank Fusion (RRF) im Hybrid-Modus
    // Müssen sich zu 1.0 summieren
    "hybrid_weights": {
      "semantic": 0.7,
      "fulltext": 0.3
    },
    // Composite-Ranking: ordnet Ergebnisse nach Relevanz x einem Prior aus
    // Wichtigkeit, Zugriffshäufigkeit und stufenabhängigem Recency-Decay
    // (siehe "Composite Ranking" unten). enabled: false stellt die reine
    // Relevanz-Reihenfolge wieder her (Verhalten vor dem Ranking).
    "ranking": {
      "enabled": true,
      "w_importance": 0.3,
      "w_access": 0.2,
      "access_norm": 50,
      // Täglicher exponentieller Decay-Satz pro Retention-Stufe. T0 ist 0 (verfällt nie).
      "decay_per_day": {
        "T0": 0,
        "T1": 0.002,
        "T2": 0.008,
        "T3": 0.02
      }
    },
    // Optionale LLM-Rerank-Stufe, nur für `recall` (siehe "Rerank" unten).
    // Standardmäßig deaktiviert: sendet bei Aktivierung die Anfrage und den
    // Text jedes Kandidaten an das konfigurierte LLM zur Relevanzbewertung,
    // ersetzt `score` (nie `semantic_score`, daher bleibt die min_score-
    // Filterung unberührt) für bewertete Kandidaten. Erfordert einen eigenen
    // BHGBRAIN_RERANK_API_KEY.
    "rerank": {
      "enabled": false,
      "provider": "openai",
      // Wie viele der (bereits gerankten) Kandidaten von `recall` pro Aufruf
      // an das LLM gesendet werden. 1-50.
      "candidate_pool": 20,
      "model": "gpt-4o-mini",
      "model_env": "BHGBRAIN_RERANK_API_KEY",
      // Jeder Fehler (Timeout, Non-2xx, fehlerhafte Antwort) fällt auf die
      // Reihenfolge vor dem Rerank zurück, statt den recall-Aufruf fehlschlagen zu lassen.
      "timeout_ms": 3000
    },
    // Maximal Marginal Relevance-Diversitäts-Neuordnung, angewendet nach dem
    // Composite Ranking (siehe "MMR-Diversitäts-Neuordnung" unten).
    // enabled: false stellt exakt die reine Composite-Relevanz-Reihenfolge wieder her.
    "mmr": {
      "enabled": true,
      "lambda": 0.7,
      "candidate_pool_multiplier": 3,
      "candidate_pool_cap": 50
    },
    // Multi-Query-Expansion: semantische Suche/Recall embedden und durchsuchen
    // mehr als eine Repräsentation der Anfrage und mergen Kandidaten anhand
    // der ID (der höhere Score gewinnt), bevor das Ranking greift (siehe
    // "Multi-Query-Expansion" unten).
    "query_expansion": {
      "enabled": true,
      // Obergrenze der insgesamt durchsuchten Varianten (Original +
      // Stoppwort-bereinigt + LLM-generiert), unabhängig von
      // llm_paraphrase.variant_count.
      "max_variants": 2,
      // Deterministische, modellfreie Variante: die Anfrage ohne englische
      // Stoppwörter, zusätzlich zum Original durchsucht, sofern sie sich
      // unterscheidet und nicht leer ist.
      "keyword_stripped": true,
      // Optionale, modellgestützte Variantengenerierung. Standardmäßig aus:
      // dies ist die erste Live-Pfad-LLM-Chat-Abhängigkeit und fügt pro
      // Aufruf Latenz/Kosten hinzu.
      "llm_paraphrase": {
        "enabled": false,
        // "paraphrase": formuliert die Anfrage um. "hyde": generiert eine
        // hypothetische Antwort-Passage und embedded diese stattdessen
        // (kann Recall verbessern, auf Kosten möglicher halluzinierter
        // Details — siehe README unten).
        "mode": "paraphrase",
        "variant_count": 2,
        // Timeout für die Chat-Completion-Anfrage; jeder Fehlschlag
        // (Timeout, Nicht-2xx, fehlender Key) degradiert stillschweigend
        // zu den modellfreien Varianten oben.
        "timeout_ms": 3000
      }
    }
  },

  // Sicherheitseinstellungen
  "security": {
    // Nicht-Loopback-HTTP-Bindungen standardmäßig ablehnen (fail-closed)
    "require_loopback_http": true,
    // Unauthentifiziertes externes HTTP explizit zulassen (protokolliert eine deutliche Warnung)
    "allow_unauthenticated_http": false,
    // Operator-Aktionen (`repair` und `backup restore`) für MCP- und REST-Aufrufer freigeben.
    // Standard false beschränkt sie auf die CLI; `backup create` und `backup list`
    // bleiben über MCP und REST in beiden Fällen verfügbar.
    "expose_admin_tools": false,
    // Zusätzliche vollständige Origins (scheme://host[:port]), die im Origin-Header
    // neben Loopback-Origins auf jeder Route akzeptiert werden (siehe Origin- und Host-Prüfungen).
    "allowed_origins": [],
    // Zusätzliche Hostnamen (ohne Port), die im Host-Header akzeptiert werden. Wird
    // zusammen mit Loopback-Namen immer erzwungen, wenn kein Bearer-Token gesetzt ist;
    // bei gesetztem Token nur, wenn diese Liste nicht leer ist (siehe Origin- und Host-Prüfungen).
    "allowed_hosts": [],
    // Token-Werte in strukturierten Logs redigieren
    "log_redaction": true,
    // Maximale Anfragen pro Minute pro Client-IP für den HTTP-Transport
    "rate_limit_rpm": 100,
    // Harte Obergrenze für die Eimer-Map des Rate-Limiters (siehe Rate Limiting).
    "rate_limit_max_buckets": 10000,
    // Maximale HTTP-Anfrage-Body-Größe in Bytes
    "max_request_size_bytes": 1048576,
    // Express-Einstellung "trust proxy". false (Standard) = req.ip ist der direkte
    // Socket-Peer (Loopback-genau). Eine positive Ganzzahl = genau so vielen
    // Reverse-Proxy-Hops vertrauen (req.ip berücksichtigt X-Forwarded-For vom
    // rechtesten, nicht-vertrauenswürdigen Eintrag). Ein Array von Strings =
    // nur Hops vertrauen, die diesen IPs/Subnetzen entsprechen. Das alte
    // boolesche true ("jedem Hop vertrauen") wird nicht mehr akzeptiert —
    // siehe Proxy-Vertrauen.
    "trust_proxy": false
  },

  // Auto-Inject-Payload-Budget (für memory://inject und memory://inject/{hint})
  "auto_inject": {
    // Budgetmenge, interpretiert gemäß budget_unit unten
    "max_chars": 30000,
    // Token-Budget (null = unbegrenzt, Zeichenbudget gilt)
    "max_tokens": null,
    // Anteil des Budgets, der für den Erinnerungsabschnitt reserviert ist,
    // damit Kategorieninhalt nicht mehr das gesamte Payload verbrauchen
    // kann, bevor eine einzige Erinnerung injiziert wird. 0 stellt das
    // bisherige Verhalten wieder her, bei dem Kategorien das gesamte
    // Budget nutzen können.
    "memory_budget_fraction": 0.4,
    // 'chars' (Standard): max_chars ist ein Zeichenbudget, unverändert
    // gegenüber vor dieser Option. 'tokens': max_chars wird als
    // geschätztes Token-Budget behandelt (Zeichen/4, keine
    // Tokenizer-Abhängigkeit), wodurch das effektive Zeichenbudget jedes
    // Abschnitts mit 4 multipliziert wird.
    "budget_unit": "chars",
    // Gierige Near-Duplicate-Unterdrückung innerhalb des hint-basierten
    // Erinnerungsabschnitts: Ein Kandidat, der deduplication.similarity_threshold
    // gegenüber einer bereits ausgewählten Erinnerung überschreitet, wird übersprungen.
    // Angepinnte Erinnerungen sind in beide Richtungen davon ausgenommen.
    "dedup_suppression": true,
    // Ob angepinnte Erinnerungen immer im Erinnerungsabschnitt enthalten sind
    // (siehe defaults.pin_limit_per_namespace sowie den Parameter `pinned`
    // von remember/tag). false deaktiviert diesen Schritt vollständig; die
    // Pin-Obergrenze wird unabhängig davon weiterhin beim Schreiben durchgesetzt.
    "pinned_enabled": true
  },

  // Observability-Einstellungen
  "observability": {
    // In-Process-Metrikenerfassung aktivieren
    "metrics_enabled": false,
    // Strukturiertes JSON-Logging verwenden (via pino)
    "structured_logging": true,
    // Log-Level: "debug" | "info" | "warn" | "error"
    "log_level": "info"
  },

  // Ingestion-Pipeline-Einstellungen
  "pipeline": {
    // LLM-gestützte Multi-Kandidaten-Extraktion aktivieren: teilt mehrfaktigen
    // `remember`-Inhalt vor Dedup/Schreiben in atomare Kandidaten-Erinnerungen auf.
    // Standard false — bewusst opt-in, da die Aktivierung einen LLM-Aufruf
    // (Kosten + Latenz) bei jedem ausreichend langen `remember` verursacht. Wenn
    // false, oder wenn kein API-Schlüssel aufgelöst wird, erzeugt die Extraktion
    // immer genau einen Kandidaten (heutiges Verhalten).
    "extraction_enabled": false,
    // Chat-Completions-Modell für die Extraktion
    "extraction_model": "gpt-4o-mini",
    // Name der Umgebungsvariable für den API-Schlüssel des Extraktionsmodells; Fallback auf OPENAI_API_KEY
    "extraction_model_env": "BHGBRAIN_EXTRACTION_API_KEY",
    // Inhalt kürzer als dies (Zeichen) überspringt den LLM-Aufruf und geht direkt
    // zur Einzelkandidaten-Extraktion
    "extraction_min_chars": 120,
    // Kandidaten über dieser Grenze werden verworfen (nicht zusammengeführt), protokolliert und gezählt
    "extraction_max_candidates": 6,
    // Timeout für die Extraktionsanfrage in Millisekunden, per AbortController erzwungen
    "extraction_timeout_ms": 4000,
    // Wenn true, Fallback auf Prüfsummen- + Volltext-Ähnlichkeits-Deduplizierung, falls Einbettung nicht verfügbar
    "fallback_to_threshold_dedup": true,
    // Aktiviert eine optionale LLM-gestützte Zusammenfassungsstufe: ein günstiger
    // Chat-Completion-Aufruf erzeugt das `summary`-Feld der Erinnerung statt des
    // kostenlosen, eingebauten extraktiven Summarizers. Standard false — wie bei
    // der Extraktion ist dies ein neuer externer Aufruf mit Kosten-/Latenz-
    // Auswirkungen, bewusst opt-in. Jeder Fehlschlag (fehlender Schlüssel,
    // Nicht-2xx, Timeout, Netzwerkfehler) fällt für diesen Schreibvorgang auf die
    // extraktive Stufe zurück; die Zusammenfassung blockiert oder verhindert nie
    // einen `remember`-/`revert`-Aufruf.
    "summarization_enabled": false,
    // Chat-Completions-Modell für die Zusammenfassung
    "summarization_model": "gpt-4o-mini",
    // Name der Umgebungsvariable für den API-Schlüssel des Zusammenfassungsmodells.
    // Standardmäßig dieselbe Variable wie extraction_model_env (beide sind
    // günstige Modellaufrufe im Schreibpfad gegen dasselbe OpenAI-Konto) — bei
    // Bedarf auf eine andere Variable für einen separaten Schlüssel verweisen.
    // Fällt wie extraction_model_env auf OPENAI_API_KEY zurück, wenn nicht gesetzt.
    "summarization_model_env": "BHGBRAIN_EXTRACTION_API_KEY",
    // Timeout für die Zusammenfassungsanfrage in Millisekunden, per AbortController erzwungen
    "summarization_timeout_ms": 3000,
    // Deterministisches, abhängigkeitsfreies Inhalts-Tagging: leitet zusätzliche
    // Tags aus code-artigen Tokens, Dateipfaden, Repo-Kurzformen (owner/repo) und
    // @Erwähnungen im normalisierten Inhalt ab und vereinigt sie mit
    // aufruferseitigen Tags. Kein LLM-Aufruf, kein Netzwerkzugriff. `false`
    // stellt exakt das Verhalten vor dieser Funktion wieder her. Siehe
    // "Automatisches Taggen" unten.
    "auto_tag_enabled": true,
    // Obergrenze für automatisch abgeleitete Tags pro Erinnerung, angewendet vor
    // der Zusammenführung mit aufruferseitigen Tags und dem Kürzen auf die
    // Obergrenze von 20 Tags (beim Kürzen haben aufruferseitige Tags immer Vorrang).
    "auto_tag_max_per_memory": 6
  },

  // Steuert die Qualitätsstufe zur Erzeugung des `summary`-Felds jeder Erinnerung.
  // true (Standard): ein abhängigkeitsfreier extraktiver Summarizer bewertet
  // jeden Satz im Inhalt nach Termhäufigkeit und wählt den repräsentativsten aus
  // (mit Fallback auf die obige LLM-Stufe, wenn pipeline.summarization_enabled
  // true ist und sie erfolgreich antwortet). false: der günstigste mögliche Weg —
  // summary ist einfach die erste Zeile des Inhalts, auf 120 Zeichen gekürzt —
  // unabhängig von pipeline.summarization_enabled.
  "auto_summarize": true
}
```

### Azure Entra ID (Managed Identity)

BHGBrain kann Azure AI Foundry mit einem Microsoft-Entra-Token einer Managed
Identity statt eines gespeicherten API-Schlüssels aufrufen. Das ist der
schlüssellose Modus: nichts in der Umgebung bereitzustellen, nichts zu
rotieren, und kein Schlüssel kann in Logs durchsickern. Er funktioniert für
Embeddings und für jedes Chat-Feature.

- **Embeddings:** `embedding.azure.auth` auf `"entra"` setzen. Der Anbieter
  sendet `Authorization: Bearer <Token>` statt des `api-key`-Headers, und
  `AZURE_FOUNDRY_API_KEY` wird nicht gelesen.
- **Chat-Features** (Extraktion, Zusammenfassung, Rerank, Query-Expansion,
  Widerspruchserkennung, Distillation): `llm.auth` auf `"entra"` setzen und
  `llm.base_url` auf die Foundry-Ressource zeigen lassen, z. B.
  `https://<resource_name>.openai.azure.com/openai/v1`. Jedes Chat-Feature
  authentifiziert sich dann mit der Managed Identity statt seines
  Feature-Schlüssels, und sein `model` muss einem Deployment-Namen auf dieser
  Ressource entsprechen.
- **Identität:** Der Maschine oder dem Container wird eine Managed Identity
  benötigt (standardmäßig system-assigned; bei user-assigned `entra.client_id`
  setzen) mit der Rolle **Cognitive Services OpenAI User** auf dem
  Foundry-Konto. Der Token-Scope ist standardmäßig
  `https://cognitiveservices.azure.com/.default` (`entra.scope`); Token werden
  vor ihrem Ablauf erneuert.
- **Fehler:** Eine fehlende Identität oder fehlende Rolle führt nie zum Absturz
  des Servers — die `embedding`-Health-Komponente meldet `degraded`, und das
  betroffene Feature fällt (oder degradiert) nach seinem eigenen Vertrag aus.
  Weder Token, Schlüssel noch Authorization-Header erscheinen in Logs oder
  Fehlermeldungen.
- **Bereitstellung:** `scripts/azure/Deploy-AzureFoundry.ps1 -ManagedIdentityPrincipalId <Objekt-ID> [-ChatModel <Modell>] [-DisableKeyAuth]`
  weist die Rolle zu, stellt optional ein Chat-Modell bereit, kann das Konto
  auf reine Entra-Authentifizierung umstellen und schreibt
  `embedding.azure.auth: "entra"` in die `config.json` (kein Schlüssel
  gespeichert). Siehe [`scripts/azure/README.md`](./scripts/azure/README.md).

Mit den Standard-Modi `"api-key"` verhält sich alles genau wie vor diesem
Feature.

---

## Umgebungsvariablen

| Variable | Erforderlich | Standard | Beschreibung |
|---|---|---|---|
| `OPENAI_API_KEY` | Ja (für OpenAI-Anbieter) | — | OpenAI API-Schlüssel. Der Server startet im **Degraded-Modus**, wenn er fehlt – semantische Suche und Ingestion schlagen fehl, Volltextsuche und Kategorie-Lesezugriffe funktionieren weiterhin. |
| `AZURE_FOUNDRY_API_KEY` | Ja (für Azure-Anbieter mit `embedding.azure.auth = "api-key"`, dem Standard) | — | Azure-API-Schlüssel für den Azure-OpenAI-kompatiblen Embeddings-Endpunkt. Bei `embedding.azure.auth = "entra"` (Managed-Identity-Token) wird er nicht gelesen. |
| `BHGBRAIN_TOKEN` | Erforderlich für nicht-Loopback-HTTP | — | Bearer-Token für HTTP-Authentifizierung. Der Server **verweigert den Start**, wenn der Host nicht Loopback ist und dieser Wert nicht gesetzt ist (außer `allow_unauthenticated_http: true`). |
| `QDRANT_API_KEY` | Erforderlich für Qdrant Cloud | — | Setzen Sie `qdrant.api_key_env` in der Konfiguration auf den Namen dieser Variable. Der Standard-Konfigurationsfeldname ist `QDRANT_API_KEY`. |
| `BHGBRAIN_DEVICE_ID` | Nein | Automatisch aus dem Hostnamen generiert | Überschreibt den Gerätebezeichner für Multi-Device-Setups. Siehe [Geräteidentitätsauflösung](#geräteidentitätsauflösung). |
| `BHGBRAIN_EXTRACTION_API_KEY` | Nein | Fällt auf `OPENAI_API_KEY` zurück | API-Schlüssel für das LLM-Extraktionsmodell, verwendet wenn `pipeline.extraction_enabled` auf `true` steht. Auch der Standardwert von `pipeline.summarization_model_env` (verwendet wenn `pipeline.summarization_enabled` auf `true` steht) — auf eine andere Variable verweisen, wenn ein separater Schlüssel für die Zusammenfassung gewünscht ist; unabhängig davon, welche Variable `summarization_model_env` benennt, fällt sie ebenso wie `extraction_model_env` auf `OPENAI_API_KEY` zurück. Wird auch von der LLM-Paraphrase/HyDE-Phase der Multi-Query-Expansion gelesen (`search.query_expansion.llm_paraphrase.enabled`, siehe [Multi-Query-Expansion](#multi-query-expansion)) sowie von der Widerspruchserkennung (`pipeline.contradiction_detection.enabled`, siehe [Deduplizierung](#deduplizierung)) — beide lösen den Schlüssel auf dieselbe Weise aus `pipeline.extraction_model_env` auf und fallen bei fehlender Variable auf `OPENAI_API_KEY` zurück. |
| `BHGBRAIN_RERANK_API_KEY` | Nein | — (**kein** Fallback auf `OPENAI_API_KEY`) | API-Schlüssel für die optionale `recall`-Rerank-Stufe, verwendet wenn `search.rerank.enabled` auf `true` steht. Anders als `BHGBRAIN_EXTRACTION_API_KEY` gibt es hier keinen impliziten Fallback — die Aktivierung des Reranking ist ein bewusster, separat verschlüsselter Opt-in, der nie stillschweigend das Embedding- oder Extraktions-Budget verbraucht. Siehe [Rerank](#rerank). |

Sicheres Bearer-Token generieren:

```bash
bhgbrain server token
# oder ohne die CLI:
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

---

## Server starten

### stdio-Modus (MCP über stdin/stdout)

Dies ist der Standardmodus für MCP-Clients wie Claude Desktop. Das Flag `--stdio` fordert explizit den stdio-Transport an.

```bash
# Entwicklung (kein Build erforderlich)
npm run dev

# Produktion über CLI
node dist/index.js --stdio

# Mit einer benutzerdefinierten Konfigurationsdatei
node dist/index.js --stdio --config=/path/to/config.json
```

### HTTP-Modus

> Dieser Transport spricht echtes MCP über HTTP — den **Streamable-HTTP**-Transport
> unter `/mcp`, sodass mehrere MCP-Clients einen einzigen, dauerhaft laufenden
> Serverprozess teilen können — zusätzlich zu einer schlichten REST-API
> (`POST /tool/:name`, `GET /resource`) für Skripte, Health-Probes und die CLI. Siehe
> „MCP-Client-Konfiguration", um einen Streamable-HTTP-fähigen Client auf `/mcp`
> zeigen zu lassen.

HTTP ist standardmäßig auf `127.0.0.1:3721` aktiviert. Setzen Sie `BHGBRAIN_TOKEN` vor dem Start, wenn Sie authentifizierten Zugriff wünschen:

```bash
export OPENAI_API_KEY=sk-...
export BHGBRAIN_TOKEN=<your-token>
node dist/index.js
```

Der Server hört standardmäßig auf `http://127.0.0.1:3721`. Verfügbare HTTP-Endpunkte:

| Endpunkt | Authentifizierung erforderlich | Beschreibung |
|---|---|---|
| `GET /health/live` | Nein | Liveness: knapp, keine Abhängigkeits-I/O — beliebig oft abfragbar |
| `GET /health/ready` | Nein | Readiness: gecachte SQLite/Qdrant-Prüfung; 503 bei degradierter Pflichtabhängigkeit |
| `GET /health` | Ja | Vollständiger Diagnose-Snapshot (Embedding, Retention, Scheduler, Circuit Breaker usw.) |
| `POST /mcp` | Ja | MCP Streamable HTTP auf MCP SDK v2: bedient `2026-07-28` (ohne Handshake) und `2025`-Ära-Clients zustandslos — es wird keine Sitzungs-ID ausgestellt oder verlangt |
| `GET /mcp` | Ja | `405` — der zustandslose Transport bietet keinen eigenständigen Event-Stream |
| `DELETE /mcp` | Ja | `405` — es gibt keine Sitzung, die beendet werden könnte |
| `POST /tool/:name` | Ja | REST-Komfortschicht: benanntes MCP-Tool direkt aufrufen |
| `GET /resource?uri=...` | Ja | REST-Komfortschicht: MCP-Ressource direkt per URI lesen |
| `GET /metrics` | Ja | Metriken im Prometheus-Format (wenn `metrics_enabled: true`) |

Jede `POST /mcp`-Anfrage wird für sich bedient: Sie erhält einen frischen,
In-Memory-MCP-Server und ein Transport, die denselben zugrunde liegenden Speicher
wie die REST-Endpunkte nutzen, und nach dem Schließen der Antwort bleibt nichts
zurück. Es wird keine `Mcp-Session-Id` ausgestellt oder verlangt — eine Anfrage
mit einer solchen ID (Überbleibsel von vor dem Upgrade) wird bedient und der
Header ignoriert. Ein inaktiver Client, ein Server-Neustart oder ein Client ohne
vorheriges `initialize` muss sich nie neu initialisieren. `GET /mcp` und
`DELETE /mcp` antworten mit `405`. Details siehe
[Health & Metrics](#health--metrics).

**Protokollversionen (`2026-07-28` und `2025`-Ära):** BHGBrain läuft auf MCP SDK v2
(`@modelcontextprotocol/server` und `@modelcontextprotocol/node`). Ein `2026-07-28`-Client
sendet bei jeder Anfrage `MCP-Protocol-Version: 2026-07-28`, `Mcp-Method: <method>` und —
bei `tools/call`, `resources/read` und `prompts/get` — `Mcp-Name: <name>`, ohne vorheriges
`initialize`-Handshake. Eine Anfrage, deren Header dem JSON-RPC-Body widersprechen (oder
eine nicht unterstützte Version nennen), wird mit `400` abgelehnt, bevor ein Tool läuft.
`2025`-Ära-Clients (z. B. derzeit Kimi CLI), die mit `initialize` (etwa `2025-11-25`)
beginnen, funktionieren weiterhin zustandslos mit einfachen JSON-Antworten. Sowohl stdio
(`--stdio`) als auch HTTP bedienen beide Ären, und jede MCP-Anfrage protokolliert
`mcp_request` mit ihrer `era` (`modern` oder `legacy`). Langlaufende Tool-Aufrufe
(`import`, `repair`, `consolidate list`, `backup create`) stoppen am nächsten sicheren
Punkt, wenn der Client die Verbindung trennt oder abbricht, und `import` und `repair`
streamen `notifications/progress`, wenn die Anfrage ein `_meta.progressToken` trägt.

Beispiele für Gesundheitsprüfungen:

```bash
curl http://127.0.0.1:3721/health/live
curl http://127.0.0.1:3721/health/ready
curl -H "Authorization: Bearer <your-token>" http://127.0.0.1:3721/health
```

Beispiel Tool-Aufruf über HTTP:

```bash
curl -X POST http://127.0.0.1:3721/tool/remember \
  -H "Authorization: Bearer <your-token>" \
  -H "Content-Type: application/json" \
  -d '{"content": "Our auth service uses JWT with 1h expiry", "type": "semantic", "tags": ["auth", "architecture"]}'
```

---

## MCP-Client-Konfiguration

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "bhgbrain": {
      "command": "node",
      "args": ["C:/path/to/BHGBrain/dist/index.js"],
      "env": {
        "OPENAI_API_KEY": "sk-..."
      }
    }
  }
}
```

### Claude Desktop (global installierte CLI)

```json
{
  "mcpServers": {
    "bhgbrain": {
      "command": "bhgbrain",
      "args": ["server", "start"],
      "env": {
        "OPENAI_API_KEY": "sk-..."
      }
    }
  }
}
```

### OpenClaw / mcporter (Streamable-HTTP-Transport)

Der HTTP-Server von BHGBrain spricht echtes MCP unter `/mcp` über den
**Streamable-HTTP**-Transport (siehe „HTTP-Modus") — starten Sie den Server einmal und
richten Sie jeden MCP-Client auf dieselbe URL, sodass sie sich einen dauerhaft
laufenden Prozess und ein SQLite-/Qdrant-Backend teilen, statt dass jeder Client sein
eigenes isoliertes `--stdio`-Kindprozess startet:

```json
{
  "mcpServers": {
    "bhgbrain": {
      "transport": "http",
      "url": "http://127.0.0.1:3721/mcp",
      "headers": {
        "Authorization": "Bearer <your-token>"
      }
    }
  }
}
```

Starten Sie zuerst den Server (`node dist/index.js` oder `bhgbrain server start`) mit
`BHGBRAIN_TOKEN` auf denselben Wert gesetzt wie im obigen Header.

#### stdio-Transport (Alternative: pro Client ein Prozess)

Clients, die nur stdio unterstützen (oder die keinen laufenden Server teilen dürfen),
können weiterhin ihr eigenes `bhgbrain-server --stdio`-Kindprozess starten. Das wird
vollständig unterstützt, allerdings erhält jeder Client, der dies tut, einen eigenen,
isolierten Prozess — kein Zustand wird mit anderen Clients geteilt, bis er nach
SQLite/Qdrant durchgeschrieben wird.

```json
{
  "mcpServers": {
    "bhgbrain": {
      "transport": "stdio",
      "command": "bhgbrain-server",
      "args": ["--stdio"],
      "env": {
        "OPENAI_API_KEY": "sk-...",
        "QDRANT_API_KEY": "..."
      }
    }
  }
}
```

Oder gegen ein Quellcode-Checkout statt der global installierten Binärdatei:

```json
{
  "mcpServers": {
    "bhgbrain": {
      "transport": "stdio",
      "command": "node",
      "args": ["/pfad/zu/BHGBrain/dist/index.js", "--stdio"],
      "env": {
        "OPENAI_API_KEY": "sk-...",
        "QDRANT_API_KEY": "..."
      }
    }
  }
}
```

> **OpenClaw läuft in WSL oder einem Container mit dem stdio-Transport?** BHGBrain
> muss in derselben Umgebung installiert sein. stdio bedeutet, dass der Client den
> Server als Kindprozess startet — der Server kann also nicht in einer separaten
> Distribution oder einem separaten Container liegen. Der Streamable-HTTP-Transport
> oben umgeht dieses Problem vollständig — richten Sie Clients in jeder Umgebung auf
> dieselbe URL `http://host:3721/mcp`. Um Speicher stattdessen über getrennte
> Serverinstanzen hinweg zu teilen, geben Sie jeder Installation ihre eigene
> SQLite-Datenbank und richten Sie alle auf denselben Qdrant-Cluster aus (siehe
> „Multi-Device-Speicher").

---

## Multi-Device-Speicher

BHGBrain unterstützt den Betrieb mehrerer Instanzen auf verschiedenen Maschinen (z. B. eine primäre Workstation und eine Cloud-Entwicklungsumgebung), die dasselbe Qdrant-Cloud-Backend teilen. Jede Instanz pflegt ihre eigene lokale SQLite-Datenbank und liest von einem gemeinsamen Vektorspeicher und schreibt in diesen.

### Funktionsweise

```mermaid
graph TD
    subgraph DevA["Device A (Workstation)"]
        SA["SQLite (local)<br/>device_id: ws-1"]
    end

    subgraph DevB["Device B (Cloud PC)"]
        SB["SQLite (local)<br/>device_id: w365"]
    end

    SA -->|"write + read"| QC
    SB -->|"write + read"| QC

    subgraph QC["Qdrant Cloud (shared backend)"]
        V["vectors"]
        CP["content payload"]
        DI["device_id index"]
    end

    SA -.->|"fallback search<br/>for Device B memories"| QC
    SB -.->|"fallback search<br/>for Device A memories"| QC

    classDef device fill:#4a90d9,stroke:#2c5f8a,color:#fff
    classDef sqlite fill:#e8a838,stroke:#b8841c,color:#fff
    classDef qdrant fill:#d94a6e,stroke:#a83050,color:#fff

    class SA,SB sqlite
    class V,CP,DI qdrant
```

Jeder Speicherschreibvorgang speichert den vollständigen Inhalt sowohl in SQLite (lokal) als auch im Qdrant-Payload (gemeinsam). Das bedeutet:

- **Kein Single Point of Failure**: Wenn die SQLite-Datenbank eines Geräts verloren geht, kann der Inhalt aus Qdrant wiederhergestellt werden.
- **Geräteübergreifende Sichtbarkeit**: Alle Geräte sehen alle Erinnerungen über Qdrant, auch wenn ihr lokales SQLite nur eine Teilmenge enthält.
- **Herkunftsverfolgung**: Jede Erinnerung wird mit der `device_id` der Instanz getaggt, die sie erstellt hat.

### Geräteidentitätsauflösung

Jede BHGBrain-Instanz löst beim Start eine stabile `device_id` auf, wobei folgende Prioritätsreihenfolge gilt:

1. **Umgebungsvariable**: `BHGBRAIN_DEVICE_ID` — hat Vorrang vor einem persistierten Wert, entsprechend dem "Umgebungsvariablen gewinnen"-Vertrag, der für jeden anderen `BHGBRAIN_*`-Override gilt (siehe [Konfiguration vs. Umgebung](#konfiguration)). Überschreibt sie ein zuvor persistiertes `device.id`, wird der neue Wert erneut persistiert.
2. **Explizite/persistierte Konfiguration**: Feld `device.id` in `config.json`
3. **Automatisch generiert**: Abgeleitet von `os.hostname()`, in Kleinbuchstaben umgewandelt und auf `[a-zA-Z0-9._-]` bereinigt

Beim ersten Start wird die aufgelöste ID in `config.json` persistiert, damit sie über Neustarts hinweg stabil bleibt, auch wenn sich der Hostname später ändert. `config.json` wird nur neu geschrieben, wenn die Geräte-ID neu generiert oder durch einen Umgebungsvariablen-Override geändert wurde — ein Start im stabilen Zustand mit bereits persistierter, unveränderter ID schreibt nicht.

```jsonc
// config.json — device-Abschnitt
{
  "device": {
    "id": "cpc-kevin-98f91"   // automatisch aus dem Hostnamen generiert, oder explizit gesetzt
  }
}
```

Die `device_id` erscheint in:
- Jedem Qdrant-Payload (als schlüsselwort-indiziertes Feld)
- Jedem SQLite-Erinnerungsdatensatz
- Suchergebnissen (damit Aufrufer identifizieren können, welches Gerät eine Erinnerung erstellt hat)

### Gemeinsames Qdrant, lokales SQLite

Jedes Gerät pflegt seine eigene SQLite-Datenbank unabhängig. Es gibt kein Synchronisationsprotokoll zwischen Geräten — Qdrant ist die gemeinsame Schicht.

**Was jedes Gerät sieht:**

| Quelle | Gerät A sieht | Gerät B sieht |
|---|---|---|
| Erinnerungen von Gerät A (über lokales SQLite) | ✅ Vollständiger Datensatz | ❌ Nicht im lokalen SQLite |
| Erinnerungen von Gerät A (über Qdrant-Fallback) | ✅ Vollständiger Datensatz | ✅ Inhalt aus Qdrant-Payload |
| Erinnerungen von Gerät B (über lokales SQLite) | ❌ Nicht im lokalen SQLite | ✅ Vollständiger Datensatz |
| Erinnerungen von Gerät B (über Qdrant-Fallback) | ✅ Inhalt aus Qdrant-Payload | ✅ Vollständiger Datensatz |

Wenn eine Suche eine Erinnerung zurückgibt, die in Qdrant existiert, aber nicht im lokalen SQLite, konstruiert BHGBrain das Ergebnis aus dem Qdrant-Payload, anstatt es stillschweigend zu verwerfen. Das bedeutet, dass beide Geräte vollständige Suchergebnisse erhalten, unabhängig davon, welches Gerät die Erinnerung erstellt hat.

### Reparatur und Wiederherstellung

```mermaid
flowchart TD
    START["repair tool invoked"] --> SCROLL["Scroll all bhgbrain_*<br/>Qdrant collections"]
    SCROLL --> LOOP{"Next point?"}
    LOOP -->|Yes| CHECK{"Point ID exists<br/>in local SQLite?"}
    CHECK -->|Yes| SKIP1["Skip<br/><i>already_in_sqlite++</i>"]
    SKIP1 --> LOOP
    CHECK -->|No| CONTENT{"Has content<br/>in Qdrant payload?"}
    CONTENT -->|No| SKIP2["Skip<br/><i>skipped_no_content++</i><br/><i>(pre-1.3 memory)</i>"]
    SKIP2 --> LOOP
    CONTENT -->|Yes| INSERT["Insert into SQLite<br/><i>Preserve original device_id</i><br/><i>recovered++</i>"]
    INSERT --> LOOP
    LOOP -->|"No more points"| REPORT["Report Stats<br/><i>collections scanned</i><br/><i>points scanned</i><br/><i>recovered / skipped / errors</i>"]

    classDef start fill:#4a90d9,stroke:#2c5f8a,color:#fff
    classDef skip fill:#6c757d,stroke:#495057,color:#fff
    classDef recover fill:#5ba85b,stroke:#3d7a3d,color:#fff
    classDef report fill:#8b5cf6,stroke:#6d3fc4,color:#fff

    class START start
    class SKIP1,SKIP2 skip
    class INSERT recover
    class REPORT report
```

Das `repair`-Tool rekonstruiert die lokale SQLite-Datenbank eines Geräts aus Qdrant. Verwenden Sie es nach:

- Einrichtung eines neuen Geräts, das ein bestehendes Qdrant-Backend teilt
- Wiederherstellung nach SQLite-Datenverlust
- Migration auf eine neue Maschine

> **Standardmäßig nur über die CLI:** `security.expose_admin_tools` steht standardmäßig
> auf `false`, sodass `repair` MCP- und REST-Aufrufern nicht angeboten wird. Führen Sie
> es über die Befehlszeile aus (`bhgbrain repair --from-qdrant`,
> `bhgbrain repair --re-embed` oder `bhgbrain repair --reconcile`), oder setzen Sie
> `security.expose_admin_tools: true`,
> um es über MCP und REST zu aktivieren (siehe
> [Freigabe von Operator-Tools](#freigabe-von-operator-tools)).

```json
// Vorschau, was wiederhergestellt würde (keine Änderungen)
{ "dry_run": true }

// Alle Erinnerungen aus Qdrant in lokales SQLite wiederherstellen
{ "dry_run": false }

// Nur Erinnerungen eines bestimmten Geräts wiederherstellen
{ "device_id": "cpc-kevin-98f91", "dry_run": false }
```

Das repair-Tool:
- Durchläuft alle Punkte über alle `bhgbrain_*` Qdrant-Sammlungen
- Fügt jede Erinnerung mit `content` in ihrem Qdrant-Payload, die im lokalen SQLite fehlt, ein
- Bewahrt die ursprüngliche `device_id`-Herkunft (oder taggt mit der lokalen Geräte-ID, falls keine vorhanden)
- Berichtet: durchsuchte Sammlungen, durchsuchte Punkte, wiederhergestellt, übersprungen (kein Inhalt), Fehler

**Hinweis**: Erinnerungen, die vor dem Feature Content-in-Qdrant gespeichert wurden (vor 1.3), haben keinen Inhalt in ihrem Qdrant-Payload und können nicht über repair wiederhergestellt werden. Nur Metadaten (Tags, Typ, Wichtigkeit) bleiben für diese Einträge erhalten.

**Automatische Hydration bei jedem Start, wiederaufnehmbar.** Dieselbe Wiederherstellung läuft auch automatisch bei jedem Serverstart ab (nicht nur bei `repair --from-qdrant`), pro Qdrant-Collection statt an die lokale Erinnerungsanzahl gekoppelt: Das Ergebnis jeder Collection wird dauerhaft in der lokalen SQLite-Datenbank festgehalten (`complete` oder `failed`), sodass eine Collection, deren Hydration fehlschlägt (ein vorübergehender Netzwerk-/Qdrant-Fehler, kein Datenproblem einzelner Punkte — siehe Hinweis oben), beim *nächsten* Start erneut versucht wird, statt dass eine zuvor erfolgreich hydrierte Collection den Fehler dauerhaft verdeckt. Eine bereits als `complete` verzeichnete Collection wird beim automatischen Pfad übersprungen (nicht erneut durchlaufen), sodass ein vollständig hydrierter Speicher bei jedem Start nur einen günstigen Qdrant-Collection-Listenaufruf kostet, keinen vollständigen erneuten Scan — `bhgbrain repair --from-qdrant` führt dagegen immer einen vollständigen erneuten Scan jeder Collection durch, unabhängig vom verzeichneten Status, da dieser Befehl selbst eine bewusste Wiederherstellungsanfrage ist. `health://status`s `components.bootstrap_hydration` meldet `"degraded"`, solange eine Collection als `failed` verzeichnet ist, und benennt sie, sodass eine hängengebliebene Collection ohne Log-Analyse sichtbar ist.

### Migration des Einbettungsmodells

Jeder Vektor wird beim Schreiben mit einer anbieterqualifizierten Identität versehen —
`<provider>/<model>@<dimensions>` (z. B. `openai/text-embedding-3-small@1536`) — sowohl
in der SQLite-Zeile als auch im Qdrant-Payload. Der Store merkt sich diese Identität
zusätzlich als Erwartung, die beim ersten Schreibvorgang nach dem Start übernommen wird.

Grund dafür: Das Mischen von Einbettungsräumen ist eine stille Korruption. Wenn Sie
`embedding.provider` oder `embedding.model` in `config.json` bei gleichbleibender
Dimensionalität ändern (z. B. Wechsel zu einer Azure-Deployment derselben Modellfamilie),
erkennt dies auf Qdrant-Ebene nichts — neue Vektoren landen in derselben Sammlung wie
alte, Kosinus-Ähnlichkeit zwischen den beiden Räumen ist bedeutungslos, und sowohl die
Recall-Relevanz als auch die Deduplizierung (die Scores des nächsten Kandidaten und
des Kandidatenfensters, die in die 0.92/0.98-Schwellenwerte einfließen) verschlechtern sich still. Eine Dimensionsänderung
schlägt stattdessen laut mit einem kryptischen Qdrant-Fehler fehl; die Herkunfts-Stempel
machen beide Fälle laut und handlungsfähig.

**Ablauf nach einer Modelländerung:**

1. Beim nächsten Start (oder Health-Check) stimmt die erwartete Identität des Stores
   nicht mehr mit der aktiven Konfiguration überein. Die `embedding`-Health-Komponente
   wird degradiert mit einer Meldung, die beide Identitäten nennt, und eine strukturierte
   `embedding_identity_mismatch`-Warnung wird geloggt.
2. Solange `embedding.refuse_writes_on_model_mismatch` auf `true` steht (Standard),
   schlagen vektorproduzierende Schreibvorgänge (remember, tag-getriggerte
   Re-Embeddings, Restore-Reconciliation) mit einem handlungsfähigen
   `CONFLICT`-Fehler fehl, der auf den Re-Embed-Pfad verweist. Lesevorgänge
   funktionieren weiter — Recall und Search bedienen weiterhin die alten Vektoren,
   nur mit degradiertem Health-Status.
3. Migration durchführen:

   ```bash
   bhgbrain repair --re-embed              # veraltete Stempel migrieren
   bhgbrain repair --re-embed --dry-run    # Vorschau, wie viele Zeilen betroffen wären
   bhgbrain repair --re-embed --include-legacy   # auch Zeilen ohne jeden Stempel einbeziehen
   ```

   Oder, wenn `security.expose_admin_tools: true` gesetzt ist, über das `repair`-MCP-/REST-Tool
   mit `mode: "re-embed"` (siehe
   [MCP-Tools-Referenz](#mcp-tools-referenz)). Die Migration embedded betroffene
   Erinnerungen in begrenzten, fortsetzbaren Batches — der Stempel selbst ist der
   Fortschrittsmarker, sodass ein unterbrochener Lauf ohne Wiederholung bereits
   abgeschlossener Zeilen fortgesetzt werden kann, und ein einzelner
   Embed/Upsert-Fehler wird isoliert statt den ganzen Batch abzubrechen.
4. Sobald keine veralteten Stempel mehr übrig sind, aktualisiert sich die erwartete
   Identität des Stores automatisch, und die `embedding`-Degradation verschwindet —
   ohne Neustart.

**Hinweise:**
- Alte Zeilen, die vor der Herkunfts-Stempelung geschrieben wurden, haben keinen
  Stempel (`null`) und gelten als „unbekannt" — sie werden beim Re-Embed
  ausgeschlossen, sofern nicht `--include-legacy` / `include_legacy: true`
  übergeben wird, damit ein erstes Upgrade nicht überraschend ein vollständiges
  Re-Embedding des gesamten Bestands (und dessen Embedding-API-Kosten) auslöst.
- Re-Embedding wird immer vom Betreiber ausgelöst — nie automatisch, da es die
  kostenpflichtige Embedding-API einmal pro migrierter Erinnerung aufruft.
- Setzen Sie `embedding.refuse_writes_on_model_mismatch` nur dann auf `false`,
  wenn Sie absichtlich zulassen möchten, dass Schreibvorgänge fortfahren und
  Einbettungsräume mischen (z. B. ein bewusstes, überwachtes Migrationsfenster) —
  der Stempel dokumentiert weiterhin, was passiert ist.
- Archivierte Erinnerungen werden nie neu eingebettet; ihre Vektoren sind bereits
  absichtlich entfernt (siehe [Verfall, Bereinigung und Archivierung](#verfall-bereinigung-und-archivierung)).

### Multi-Device-Konfigurationsbeispiel

**Gerät A** (`config.json`):
```jsonc
{
  "device": { "id": "workstation" },
  "qdrant": {
    "mode": "external",
    "external_url": "https://your-cluster.cloud.qdrant.io",
    "api_key_env": "QDRANT_API_KEY"
  }
}
```

**Gerät B** (`config.json`):
```jsonc
{
  "device": { "id": "cloud-pc" },
  "qdrant": {
    "mode": "external",
    "external_url": "https://your-cluster.cloud.qdrant.io",
    "api_key_env": "QDRANT_API_KEY"
  }
}
```

Beide verweisen auf denselben Qdrant-Cluster. Jedes erhält seine eigene `device_id`. Alle Erinnerungen fließen in dieselben Vektorsammlungen und sind für beide Instanzen sichtbar.

---

## Speicherverwaltung

Dieser Abschnitt beschreibt den vollständigen Speicherlebenszyklus – von der Aufnahme über die Klassifizierung, Deduplizierung, Zugriffsverfolgung, Beförderung, Verfall bis hin zum endgültigen Ablauf oder zur dauerhaften Aufbewahrung.

### Speicher-Datenmodell

Jede in BHGBrain gespeicherte Erinnerung ist ein `MemoryRecord` mit folgenden Feldern:

| Feld | Typ | Beschreibung |
|---|---|---|
| `id` | `string (UUID)` | Global eindeutiger Bezeichner |
| `namespace` | `string` | Scoping-Namensraum (z. B. `"global"`, `"project/alpha"`, `"user/kevin"`) |
| `collection` | `string` | Untergruppe innerhalb eines Namensraums (z. B. `"general"`, `"architecture"`, `"decisions"`) |
| `type` | `"episodic" \| "semantic" \| "procedural"` | Speichertyp (siehe Speichertypen) |
| `category` | `string \| null` | Kategoriename, wenn diese Erinnerung an eine persistente Richtlinienkategorie gebunden ist |
| `content` | `string` | Der vollständige Speicherinhalt (bis zu 100.000 Zeichen) |
| `summary` | `string` | Automatisch generierte Zusammenfassung der ersten Zeile (bis zu 120 Zeichen) |
| `tags` | `string[]` | Freie Tags (alphanumerisch + Bindestriche, max. 20 Tags, max. 100 Zeichen je Tag). Enthält sowohl aufruferseitige als auch automatisch abgeleitete Tags — siehe [Automatisches Taggen](#automatisches-taggen). |
| `source` | `"cli" \| "api" \| "agent" \| "import" \| "distillation"` | Wie die Erinnerung erstellt wurde. `"distillation"` wird nur vom geplanten Destillationsauftrag geschrieben (siehe [Gedächtnis-Destillation](#gedächtnis-destillation)) |
| `checksum` | `string` | SHA-256-Hash des normalisierten Inhalts (wird für exakte Deduplizierung verwendet) |
| `embedding` | `number[]` | Vektoreinbettung (nicht in SQLite gespeichert; liegt in Qdrant) |
| `importance` | `number (0–1)` | Wichtigkeitsbewertung (Standard 0.5) |
| `retention_tier` | `"T0" \| "T1" \| "T2" \| "T3"` | Lebenszyklusstufe, die TTL und Bereinigungsverhalten steuert |
| `expires_at` | `string (ISO 8601) \| null` | Ablaufzeitstempel (null für T0 – läuft nie ab) |
| `decay_eligible` | `boolean` | Ob die Erinnerung an der TTL-Bereinigung teilnimmt (false für T0) |
| `review_due` | `string (ISO 8601) \| null` | T1-Überprüfungsdatum (gesetzt auf created_at + 365 Tage; bei Zugriff zurückgesetzt) |
| `access_count` | `number` | Anzahl der Abrufe dieser Erinnerung |
| `last_accessed` | `string (ISO 8601)` | Zeitstempel des letzten Abrufs |
| `last_operation` | `"ADD" \| "UPDATE" \| "DELETE" \| "NOOP"` | Zuletzt angewendeter Schreibvorgang |
| `merged_from` | `string \| null` | ID der Erinnerung, aus der diese zusammengeführt wurde (Deduplizierungs-UPDATE-Pfad) |
| `derived_from` | `string[] \| null` | IDs der archivierten T2/T3-episodischen Quellerinnerungen, aus denen diese Erinnerung destilliert wurde. Nur vom Destillationsauftrag gesetzt; `null` bei jedem gewöhnlichen Schreibvorgang (siehe [Gedächtnis-Destillation](#gedächtnis-destillation)) |
| `archived` | `boolean` | Ob diese Erinnerung soft-archiviert ist (von Suche/Recall ausgeschlossen) |
| `vector_synced` | `boolean` | Ob der Qdrant-Vektor mit dem SQLite-Zustand synchron ist |
| `pinned` | `boolean` | Ob diese Erinnerung immer in `memory://inject`-Payloads enthalten ist, begrenzt durch `defaults.pin_limit_per_namespace`; hat keine Auswirkung auf `search`/`recall` |
| `device_id` | `string \| null` | Bezeichner der BHGBrain-Instanz, die diese Erinnerung erstellt hat (siehe [Multi-Device-Speicher](#multi-device-speicher)) |
| `created_at` | `string (ISO 8601)` | Erstellungszeitstempel |
| `updated_at` | `string (ISO 8601)` | Letzter Aktualisierungszeitstempel |
| `last_accessed` | `string (ISO 8601)` | Letzter Abrufzeitstempel |

#### SQLite-Schema

Die Tabelle `memories` verfügt über umfassende Indizes für effizientes Filtern:

```sql
CREATE INDEX idx_memories_namespace   ON memories(namespace);
CREATE INDEX idx_memories_collection  ON memories(namespace, collection);
CREATE INDEX idx_memories_checksum    ON memories(namespace, checksum);
CREATE INDEX idx_memories_type        ON memories(namespace, type);
CREATE INDEX idx_memories_category    ON memories(category);
CREATE INDEX idx_memories_tier        ON memories(namespace, collection, retention_tier);
CREATE INDEX idx_memories_expiry      ON memories(decay_eligible, expires_at);
CREATE INDEX idx_memories_review_due  ON memories(retention_tier, review_due);
CREATE INDEX idx_memories_archived    ON memories(archived);
CREATE INDEX idx_memories_vector_sync ON memories(vector_synced);
CREATE INDEX idx_memories_pinned      ON memories(namespace, pinned);
```

#### Qdrant-Payload-Indizes

Jede Qdrant-Sammlung pflegt folgende Payload-Indizes für effizientes vektorseitiges Filtern:

- `namespace` (Schlüsselwort)
- `type` (Schlüsselwort)
- `retention_tier` (Schlüsselwort)
- `decay_eligible` (Boolean)
- `expires_at` (Integer – gespeichert als Unix-Epoch-Sekunden)
- `device_id` (Schlüsselwort)

---

### Speichertypen

Jede Erinnerung wird einem von drei semantischen Typen zugeordnet. Der Typ wird für die Filterung bei Recall und Suche verwendet und beeinflusst die bei der Aufnahme zugewiesene Standard-Aufbewahrungsstufe.

| Typ | Bedeutung | Typische Inhalte | Standard-Stufe |
|---|---|---|---|
| `episodic` | Ein spezifisches Ereignis, eine Beobachtung oder ein Vorfall zu einem bestimmten Zeitpunkt | Besprechungsergebnisse, Debugging-Sitzungen, Aufgabenkontext, was während eines Sprints passiert ist | `T2` (operativ) |
| `semantic` | Eine Tatsache, ein Konzept oder ein Wissenselement, das nicht an einen bestimmten Zeitpunkt gebunden ist | Wie ein System funktioniert, was ein Begriff bedeutet, ein Konfigurationswert, ein Datenmodell | `T2` (operativ) |
| `procedural` | Ein Prozess, ein Arbeitsablauf oder eine Schritt-für-Schritt-Anleitung | Runbooks, Deployment-Schritte, Codierungsstandards, Vorgehensweisen bei Aufgaben | `T1` (institutionell) |

**Wie der Typ die Stufenzuweisung beeinflusst:**
- `source: agent` + `type: procedural` → automatisch `T1` (institutionell) zugewiesen
- `source: agent` + `type: episodic` → automatisch `T2` (operativ) zugewiesen
- `source: cli` (beliebiger Typ) → automatisch `T2` (operativ) zugewiesen
- `source: import` mit T0-Inhaltssignalen → `T0` unabhängig vom Typ

Wenn Sie keinen Typ angeben, verwendet die Pipeline standardmäßig `"semantic"`.

---

### Namensräume und Sammlungen

**Namensräume** sind übergeordnete Scoping-Bezeichner, die Erinnerungen aus verschiedenen Kontexten, Benutzern oder Projekten voneinander isolieren. Alle Tool-Operationen erfordern einen Namensraum (Standard: `"global"`).

- Namensraum-Muster: `^[a-zA-Z0-9/-]{1,200}$` – alphanumerische Zeichen, Bindestriche und Schrägstriche
- Beispiele: `"global"`, `"project/alpha"`, `"user/kevin"`, `"tenant/acme-corp"`
- Erinnerungen in verschiedenen Namensräumen werden in gegenseitigen Suchen niemals zurückgegeben
- Jedes Namensraum+Sammlungs-Paar wird einer eigenen Qdrant-Sammlung zugeordnet (benannt `bhgbrain_{namespace}_{collection}`)

**Sammlungen** sind Untergruppen innerhalb eines Namensraums. Sie ermöglichen es, Erinnerungen nach Thema oder Zweck zu partitionieren, ohne vollständig getrennte Namensräume zu erstellen.

- Sammlungs-Muster: `^[a-zA-Z0-9-]{1,100}$`
- Beispiele: `"general"`, `"architecture"`, `"decisions"`, `"onboarding"`
- Sammlungen werden in der SQLite-Tabelle `collections` mit ihrem Einbettungsmodell und ihren Dimensionen verfolgt, die bei der Erstellung festgelegt werden – Sie können keine Einbettungsmodelle innerhalb einer Sammlung mischen
- Verwenden Sie das MCP-Tool `collections`, um Sammlungen aufzulisten, zu erstellen oder zu löschen

**Isolierungsgarantien:**
- SQLite-Abfragen filtern immer zuerst nach `namespace`
- Qdrant-Suchen enthalten einen `namespace`-Payload-Filter, auch wenn eine bestimmte Sammlung durchsucht wird
- Das Löschen einer Sammlung entfernt alle zugehörigen Erinnerungen aus sowohl SQLite als auch Qdrant

---

### Aufbewahrungsstufen

Jeder Erinnerung wird bei der Aufnahme eine **Aufbewahrungsstufe** zugewiesen, die ihren gesamten Lebenszyklus bestimmt – wie lange sie gespeichert bleibt, wie sie bereinigt wird, wie streng sie dedupliziert wird und ob sie jemals abläuft.

| Stufe | Bezeichnung | Standard-TTL | Verfallsberechtigt | Beispiele |
|---|---|---|---|---|
| `T0` | **Grundlegend** | Nie (dauerhaft) | Nein | Architektur-Referenzen, gesetzliche Anforderungen, Unternehmensrichtlinien, Compliance-Vorgaben, Buchhaltungsstandards, ADRs, Sicherheits-Runbooks |
| `T1` | **Institutionell** | 365 Tage seit letztem Zugriff | Ja (mit review_due-Verfolgung) | Software-Designentscheidungen, API-Verträge, Deployment-Runbooks, Codierungsstandards, Lieferantenvereinbarungen, prozedurales Wissen |
| `T2` | **Operativ** | 90 Tage seit letztem Zugriff | Ja | Projektstatus, Sprint-Entscheidungen, Besprechungsergebnisse, technische Untersuchungen, aktueller Aufgabenkontext |
| `T3` | **Transient** | 30 Tage seit letztem Zugriff | Ja | Trouble-Tickets, E-Mail-Zusammenfassungen, Tagesberichte, ad-hoc-Debugging-Sitzungen, kurzlebige Aufgabennotizen |

**Wesentliche Eigenschaften nach Stufe:**

- **T0**: `expires_at` ist immer `null`. `decay_eligible` ist immer `false`. T0-Erinnerungen können nicht automatisch bereinigt werden. Aktualisierungen von T0-Erinnerungen lösen einen Revisions-Snapshot in der Tabelle `memory_revisions` aus (append-only-Verlauf). T0-Erinnerungen verfallen im Composite Ranking nie (`decay_per_day.T0` ist standardmäßig `0`) und behalten so über alle Suchmodi hinweg einen dauerhaften Ranking-Vorteil.

- **T1**: `review_due` wird auf `created_at + 365 Tage` gesetzt und bei jedem Zugriff zurückgesetzt. Erinnerungen, die ihrem `expires_at` nahekommen, werden in den Suchergebnissen mit `expiring_soon: true` markiert.

- **T2**: Die Standard-Stufe für die meisten Erinnerungen. 90-Tage-Gleitfenster – jeder Zugriff setzt die TTL-Uhr zurück.

- **T3**: Die aggressivste Stufe. Per Mustererkennung identifizierte transiente Inhalte (Tickets, E-Mails, Standup-Notizen) werden automatisch hier eingestuft. 30-Tage-Gleitfenster.

**Kapazitätsbudgets:**

| Stufe | Standard-Budget | Hinweise |
|---|---|---|
| T0 | Unbegrenzt | Grundlegendes Wissen muss immer Platz finden |
| T1 | 100.000 | Institutionelles Wissen |
| T2 | 200.000 | Operative Erinnerungen |
| T3 | 200.000 | Transiente Erinnerungen |

Wenn ein Stufenbudget überschritten wird, meldet der Health-Endpunkt `degraded` und der Bereinigungsauftrag priorisiert diese Stufe im nächsten Zyklus.

---

### Stufenlebenszyklus – Zuweisung, Beförderung, Gleitendes Fenster

#### Stufenzuweisung

Die Stufenzuweisung erfolgt in der Schreibpipeline in dieser Prioritätsreihenfolge:

1. **Explizite Aufrufer-Überschreibung:** Wenn `retention_tier` an das Tool `remember` übergeben wird, wird dieser Wert bedingungslos verwendet.

2. **Kategoriebasiert:** Wenn die Erinnerung an eine Kategorie gebunden ist (über das Feld `category`), ist sie immer `T0`. Kategorien repräsentieren persistente Richtlinien-Slots und laufen nie ab.

3. **Quelle + Typ-Heuristiken:**
   - `source: agent` + `type: procedural` → `T1`
   - `source: agent` + `type: episodic` → `T2`
   - `source: cli` → `T2`

4. **Inhalts-Mustererkennung für transiente Signale (→ T3):**
   - Jira/Ticket-Referenzen: `JIRA-1234`, `incident-456`, `case-789`
   - E-Mail-Metadaten: `From:`, `Subject:`, `fw:`, `re:`
   - Zeitliche Marker: `today`, `this week`, `by friday`, `standup`, `meeting minutes`, `action items`
   - Quartalreferenzen: `Q1 2026`, `Q3 2025`

5. **T0-Schlüsselwortsignale (→ T0 für Importe):**
   Wenn `source: import` und der Inhalt oder die Tags eines der folgenden enthält:
   `architecture`, `design decision`, `adr`, `rfc`, `contract`, `schema`, `legal`, `compliance`, `policy`, `standard`, `accounting`, `security`, `runbook`
   → wird `T0` zugewiesen.

6. **T0-Schlüsselwortsignale (→ T0 für alle Quellen):**
   Die gleichen T0-Schlüsselwörter werden für alle Quellen geprüft (die T3-transienten Muster werden zuerst geprüft). Wenn ein T0-Schlüsselwort ohne transientes Muster übereinstimmt, ist die Erinnerung `T0`.

7. **Standard:** `T2` – der sichere, nachsichtige Standard.

```mermaid
flowchart TD
    START["Memory Ingested"] --> Q1{"Explicit<br/>retention_tier<br/>provided?"}
    Q1 -->|Yes| USE["Use provided tier"]
    Q1 -->|No| Q2{"Has category?"}
    Q2 -->|Yes| T0A["T0 — Foundational"]
    Q2 -->|No| Q3{"source:agent +<br/>type:procedural?"}
    Q3 -->|Yes| T1A["T1 — Institutional"]
    Q3 -->|No| Q4{"source:agent +<br/>type:episodic?"}
    Q4 -->|Yes| T2A["T2 — Operational"]
    Q4 -->|No| Q5{"Transient pattern<br/>match?<br/><i>JIRA-1234, From:, standup...</i>"}
    Q5 -->|Yes| T3A["T3 — Transient"]
    Q5 -->|No| Q6{"T0 keyword<br/>match?<br/><i>architecture, compliance...</i>"}
    Q6 -->|Yes| T0B["T0 — Foundational"]
    Q6 -->|No| T2B["T2 — Default"]

    classDef t0 fill:#dc3545,stroke:#a71d2a,color:#fff
    classDef t1 fill:#e8a838,stroke:#b8841c,color:#fff
    classDef t2 fill:#4a90d9,stroke:#2c5f8a,color:#fff
    classDef t3 fill:#6c757d,stroke:#495057,color:#fff
    classDef decision fill:#f0f4f8,stroke:#4a90d9,color:#333

    class T0A,T0B t0
    class T1A t1
    class T2A,T2B,USE t2
    class T3A t3
```

#### Bei Zuweisung berechnete Stufenmetadaten

```typescript
{
  retention_tier: "T2",               // zugewiesene Stufe
  expires_at: "2026-06-14T12:00:00Z", // created_at + TTL-Tage
  decay_eligible: true,               // false nur für T0
  review_due: null                    // nur für T1 gesetzt
}
```

Für T1-Erinnerungen wird `review_due` auf `created_at + tier_ttl.T1` (Standard 365 Tage) gesetzt und bei jedem Abruf zurückgesetzt.

#### Automatische Beförderung bei Zugriff

Wenn eine Erinnerung in Stufe `T2` oder `T3` den Zugriffsschwellenwert (`auto_promote_access_threshold`, Standard 5) erreicht, wird sie automatisch eine Stufe befördert:

- `T3` → `T2`
- `T2` → `T1`

Eine automatische Beförderung zu `T0` ist nicht möglich. Das manuelle Hochstufen auf `T0` ist möglich, indem `retention_tier: "T0"` bei einem nachfolgenden `remember`-Aufruf übergeben wird (was den UPDATE-Pfad auslöst) oder über die CLI `bhgbrain tier set <id> T0`.

Beförderung ist **monoton** – eine automatische Rückstufung findet nie statt. Eine Stufenrückstufung erfordert eine explizite Benutzeraktion.

Wenn eine Erinnerung befördert wird, wird ihr `expires_at` aus der TTL der neuen Stufe neu berechnet, wobei der aktuelle Zeitstempel als Gleitfenster-Ankerpunkt verwendet wird.

```mermaid
stateDiagram-v2
    [*] --> T3: New memory<br/>assigned T3

    T3: T3 — Transient<br/>TTL: 30 days
    T2: T2 — Operational<br/>TTL: 90 days
    T1: T1 — Institutional<br/>TTL: 365 days
    T0: T0 — Foundational<br/>TTL: ∞ (never)

    T3 --> T2: Auto-promote<br/>(5 accesses)
    T2 --> T1: Auto-promote<br/>(5 accesses)
    T1 --> T0: Manual only<br/>(explicit tier set)

    T3 --> Expired: TTL exceeded<br/>(no access in 30d)
    T2 --> Expired: TTL exceeded<br/>(no access in 90d)
    T1 --> Expired: TTL exceeded<br/>(no access in 365d)

    T3 --> T3: Access resets<br/>sliding window
    T2 --> T2: Access resets<br/>sliding window
    T1 --> T1: Access resets<br/>sliding window

    Expired --> Archive: archive_before_delete<br/>= true
    Expired --> Deleted: archive_before_delete<br/>= false
    Archive --> Deleted: Cleanup cycle

    [*] --> T2: Default assignment
    [*] --> T0: Category or<br/>explicit T0
    [*] --> T1: agent + procedural
```

#### Gleitende Fenster-Ablaufzeit

Wenn `sliding_window_enabled: true` (der Standard), setzt jeder erfolgreiche Abruf über `recall`, `search` oder `memory://inject` die TTL-Uhr zurück:

```
neues expires_at = max(aktuelles expires_at, jetzt + tier_ttl)
```

Das bedeutet: Eine aktiv genutzte Erinnerung läuft nie ab, während eine nie abgerufene Erinnerung ihre TTL erreicht und bereinigt wird. Erinnerungen, auf die kurz vor Ablauf einmalig zugegriffen wird, erhalten ab diesem Zugriff ein vollständiges neues TTL-Fenster.

Die Zugriffsverfolgung erfolgt gebündelt nach jeder Suche (bis zu 5 Sekunden verzögerter Flush), um synchrone Datenbankschreibvorgänge auf dem Lesepfad zu vermeiden.

---

### Deduplizierung

BHGBrain verhindert das Speichern doppelter oder nahezu doppelter Inhalte durch eine zweiphasige Deduplizierungspipeline.

```mermaid
flowchart TD
    A["Incoming Content"] --> B["Content Normalization<br/><i>strip controls, collapse blanks</i>"]
    B --> C{"Secret Detected?"}
    C -->|Yes| REJECT["❌ REJECT<br/>INVALID_INPUT"]
    C -->|No| D["SHA-256 Checksum"]
    D --> E{"Exact Match<br/>in namespace?"}
    E -->|Yes| NOOP1["🔄 NOOP<br/>Return existing ID"]
    E -->|No| F["Embed Content<br/><i>OpenAI text-embedding-3-small</i>"]
    F --> G["Semantic Dedup<br/>Top-10 similarity search"]
    G --> H{"Highest Cosine<br/>Similarity Score"}
    H -->|"score ≥ noop threshold"| NOOP2["🔄 NOOP<br/>Near-duplicate found"]
    H -->|"score ≥ update threshold"| UPD["✏️ UPDATE Path"]
    H -->|"score < update threshold"| WIN{"candidate_window:<br/>N corroborators ≥<br/>(update − margin)?"}
    WIN -->|"Yes (≥ corroboration_count)"| CORR["✏️ UPDATE Path<br/>(corroborated)"]
    WIN -->|"No"| ADD["➕ ADD Path"]

    UPD --> U1["Merge tags (union)"]
    CORR --> U1
    U1 --> U2["Replace content"]
    U2 --> U3["importance = max(old, new)"]
    U3 --> U4["SQLite UPDATE"]
    U4 --> U5["Qdrant Upsert"]

    ADD --> A1["Tier Assignment"]
    A1 --> A2["SQLite INSERT"]
    A2 --> A3["Qdrant Upsert"]

    classDef reject fill:#dc3545,stroke:#a71d2a,color:#fff
    classDef noop fill:#6c757d,stroke:#495057,color:#fff
    classDef update fill:#e8a838,stroke:#b8841c,color:#fff
    classDef add fill:#5ba85b,stroke:#3d7a3d,color:#fff
    classDef process fill:#4a90d9,stroke:#2c5f8a,color:#fff

    class REJECT reject
    class NOOP1,NOOP2 noop
    class UPD,CORR,U1,U2,U3,U4,U5 update
    class ADD,A1,A2,A3 add
    class A,B,C,D,E,F,G,H,WIN process
```

#### Phase 1: Exakte Deduplizierung (Prüfsumme)

Bevor eine Einbettung generiert wird, wird der normalisierte Inhalt mit SHA-256 gehasht. Wenn bereits eine Erinnerung mit demselben Namensraum und derselben Prüfsumme existiert (und nicht archiviert ist), gibt die Operation sofort `NOOP` zurück, ohne API-Aufrufe zu machen.

```
checksum = SHA-256(normalizeContent(content))
```

#### Phase 2: Semantische Deduplizierung (Vektorähnlichkeit)

Wenn keine exakte Übereinstimmung gefunden wird, wird der Inhalt eingebettet und die 10 ähnlichsten vorhandenen Erinnerungen in der Sammlung werden aus Qdrant abgerufen. Basierend auf Kosinus-Ähnlichkeitsscores und der zugewiesenen Stufe der Erinnerung wird eine von vier Entscheidungen getroffen:

| Entscheidung | Bedingung | Auswirkung |
|---|---|---|
| `NOOP` | Score des nächsten Kandidaten ≥ NOOP-Schwellenwert | Inhalt gilt als Duplikat; ID der vorhandenen Erinnerung wird ohne Schreibvorgang zurückgegeben |
| `DELETE` | Score des nächsten Kandidaten ≥ UPDATE-Schwellenwert **und** der Inhalt macht die Übereinstimmung explizit ungültig (z. B. "nicht mehr wahr", "Korrektur:", "vergiss das") | Die vorhandene Erinnerung wird gelöscht und der Kandidat wird als neue Erinnerung gespeichert, die über `merged_from` darauf verweist |
| `DELETE` (opt-in) | Score des nächsten Kandidaten liegt im UPDATE-Band, die Phrasen-Heuristik oben hat **nicht** angeschlagen, `pipeline.contradiction_detection.enabled` ist `true`, und eine LLM-Entailment-Prüfung klassifiziert den Kandidaten relativ zur vorhandenen Erinnerung als `contradict` | Gleiche Wirkung wie das phrasenbasierte `DELETE` oben — die vorhandene Erinnerung wird gelöscht und der Kandidat wird als neue Erinnerung gespeichert, die über `merged_from` darauf verweist |
| `UPDATE` | Score des nächsten Kandidaten ≥ UPDATE-Schwellenwert | Inhalt ist eine Aktualisierung einer vorhandenen; Tags zusammenführen, Inhalt und Prüfsumme aktualisieren, ID beibehalten |
| `UPDATE` (korroboriert) | Score des nächsten Kandidaten < UPDATE-Schwellenwert, **aber** mindestens `deduplication.corroboration_count` Kandidaten innerhalb des Fensters der obersten `deduplication.candidate_window` (einschließlich des nächsten) erreichen ≥ `UPDATE-Schwellenwert − deduplication.corroboration_margin` | Mehrere nahezu identische Erinnerungen bilden unabhängig einen Cluster nahe dem Schwellenwert; Zusammenführung mit dem höchstbewerteten Kandidaten, genau wie bei einem direkten `UPDATE` |
| `ADD` | Score des nächsten Kandidaten < UPDATE-Schwellenwert und kein korroborierter Cluster gefunden | Wirklich neue Erinnerung; mit neuer UUID erstellen |

Das obige Diagramm zeigt die Pfade NOOP/UPDATE/ADD; DELETE ist eine Variante des UPDATE-Pfads, die ausgelöst wird, wenn entweder die phrasenbasierte Ungültigkeits-Heuristik anschlägt, oder (opt-in, siehe unten) eine LLM-Entailment-Prüfung einen Kandidaten im UPDATE-Band als Widerspruch zur vorhandenen Erinnerung klassifiziert. NOOP und DELETE werden immer ausschließlich anhand des nächsten Kandidaten entschieden — Korroboration gilt für sie nie (siehe "Kandidatenfenster und Korroboration" unten).

**Widerspruchserkennung (opt-in, standardmäßig aus):** Die obige Phrasen-Heuristik erkennt nur Kandidaten, die explizit sagen, dass sie eine Korrektur sind ("nicht mehr wahr", "Korrektur:", ...). Ein Kandidat zum gleichen Thema, der ohne eine dieser Phrasen widerspricht — z. B. "Wir sind zu Postgres migriert", wenn der Speicher bereits "wir verwenden MySQL" enthält — fällt stillschweigend durch zu `UPDATE`, und beide Fakten koexistieren. Wird `pipeline.contradiction_detection.enabled: true` gesetzt, schließt das diese Lücke: Für Kandidaten, die im UPDATE-Band landen *und* die Phrasen-Heuristik nicht bereits ausgelöst haben, macht die Pipeline einen einzigen LLM-Aufruf (unter Wiederverwendung der `pipeline.extraction_model` / `pipeline.extraction_model_env`-Zugangsdaten — keine separate Modell- oder API-Schlüssel-Konfiguration), der den Kandidaten relativ zur vorhandenen Erinnerung als `agree`, `refine` oder `contradict` klassifiziert. Nur `contradict` ändert das Verhalten und führt zum gleichen Lösch-und-Ersetzen-Pfad wie die Phrasen-Heuristik; `agree`/`refine` fallen beide durch zum bestehenden `UPDATE`-Merge, identisch zum heutigen Verhalten. Die Phrasen-Heuristik wird immer zuerst geprüft und bricht ohne LLM-Aufruf ab, sobald sie zutrifft, sodass explizite Korrekturen weiterhin kostenlos und sofort bleiben.

| `pipeline.contradiction_detection.*`-Feld | Standard | Bedeutung |
|---|---|---|
| `enabled` | `false` | Schaltet die LLM-Entailment-Prüfung für Schreibvorgänge im UPDATE-Band ein. Standardmäßig aus: keine Verhaltensänderung, keine zusätzliche Latenz/Kosten, bis ein Betreiber sich dafür entscheidet. |
| `timeout_ms` | `5000` | Obergrenze für den Entailment-Aufruf. Bei Timeout, Netzwerkfehler, Nicht-2xx-Antwort oder einer nicht parsbaren/nicht gelisteten Klassifikation greift die Pipeline auf den bisherigen Zustand zurück — sie verfährt genau so, als wäre die Funktion für diesen Schreibvorgang deaktiviert — und protokolliert eine `contradiction_check_degraded`-Warnung, statt den Schreibvorgang zu blockieren oder abzulehnen. |

**Abzuwägender Kompromiss vor der Aktivierung:** Die heutige Lücke ist ein falsch-negatives Ergebnis (ein echter Widerspruch bleibt unentdeckt; beide Erinnerungen bleiben bestehen, und eine spätere explizite Korrektur behebt es trotzdem). Eine fehlerhafte LLM-Klassifikation von `refine` als `contradict` ist ein falsch-positives Ergebnis, das stillschweigend eine Erinnerung löscht, die noch zutraf — und da Löschen-und-Ersetzen den Inhalt der gelöschten Erinnerung nicht in der Revisionshistorie bewahrt, ist dieser Verlust nicht trivial rückgängig zu machen. Die Prüfung ist konservativ formuliert (Temperatur 0, "nicht sicher → kein contradict") und ist deshalb standardmäßig deaktiviert; wer sie aktiviert, sollte diesen Kompromiss im Blick haben.

**Stufenspezifische Deduplizierungsschwellenwerte:**

Der Basis-`similarity_threshold` (Standard 0.92) wird pro Stufe angepasst, da T0/T1-Erinnerungen strengere Übereinstimmung erfordern (Beinahe-Duplikate können beabsichtigte Versionierung darstellen), und T3 aggressiver ist:

| Stufe | NOOP-Schwellenwert | UPDATE-Schwellenwert |
|---|---|---|
| `T0` | 0.98 | max(Basis, 0.95) |
| `T1` | 0.98 | max(Basis, 0.95) |
| `T2` | 0.98 | Basis (0.92) |
| `T3` | 0.95 | max(Basis, 0.90) |

**Kandidatenfenster und Korroboration:**

Die Qdrant-Ähnlichkeitssuche ruft bereits die obersten 10 Kandidaten ab, aber standardmäßig prüft der Klassifikator für NOOP/DELETE/direktes UPDATE nur den einzigen nächsten. Wenn dieser nächste Kandidat *unter* dem UPDATE-Schwellenwert liegt, prüft die Pipeline zusätzlich, ob mehrere andere Kandidaten unabhängig voneinander nahe demselben Schwellenwert clustern — mehrere Beinahe-Wiederholungen derselben Tatsache sollten zu einer Erinnerung zusammengeführt werden, statt jeweils eine neue Variante per ADD anzulegen. Konkret: Liegen innerhalb der obersten `deduplication.candidate_window` Kandidaten (Standard 5, gedeckelt bei 10 — der bereits abgerufenen Obergrenze) mindestens `deduplication.corroboration_count` (Standard 2) mit einem Score ≥ `UPDATE-Schwellenwert − deduplication.corroboration_margin` (Standard 0.03), klassifiziert der Schreibvorgang `UPDATE` gegen den höchstbewerteten dieser Kandidaten statt `ADD`. Dies ist ausschließlich eine Einwegeskalation: Sie kann ein `ADD` in ein `UPDATE` verwandeln, ändert aber nie eine `NOOP`- oder `DELETE`-Entscheidung, und zielt immer auf den höchstbewerteten Kandidaten (keine neue Logik zur Konfliktlösung nötig). Mit `deduplication.corroboration_enabled: false` wird dieser Pfad vollständig deaktiviert und die Klassifikation vor der Erweiterung (nur einzelner Kandidat) wiederhergestellt; dies ist unabhängig von `deduplication.enabled`, das die semantische Deduplizierung insgesamt abschaltet. Wenn der Korroborationspfad greift, wird eine strukturierte `corroborated_dedup`-Warnung protokolliert (`targetId`, `topScore`, `corroborators`), damit Betreiber überwachen können, wie oft er auslöst, und Marge/Anzahl anpassen können.

**UPDATE-Zusammenführungsverhalten:**
- Tags werden vereinigt (vorhandene Tags ∪ neue Tags)
- Inhalt wird durch die neue Version ersetzt
- Wichtigkeit wird auf `max(vorhandene Wichtigkeit, neue Wichtigkeit)` gesetzt
- Aufbewahrungsstufe und Ablaufzeit werden aus der Klassifizierung des neuen Inhalts neu berechnet

**Fallback-Verhalten:**
Wenn der Einbettungsanbieter nicht verfügbar ist und `pipeline.fallback_to_threshold_dedup: true`, wechselt die Pipeline auf einen vektorlosen Dedup-Pfad, statt den Schreibvorgang fehlschlagen zu lassen. Exakte Prüfsummen-Treffer führen weiterhin sofort zu `NOOP` wie in Phase 1. Für alles andere nutzt die Pipeline die SQLite-Volltextsuche über denselben Namensraum/dieselbe Sammlung, um die ähnlichste vorhandene Erinnerung zu finden, und bewertet sie mit einer deterministischen Wortüberlappungs-Ähnlichkeit (nicht dem Vektor-Kosinuswert); bei Erreichen oder Überschreiten des `UPDATE`-Schwellenwerts wird der Inhalt in diese Erinnerung zusammengeführt (`UPDATE`, mit `vector_synced: false`), andernfalls wird er als neue Erinnerung nur in SQLite geschrieben (`ADD`, `vector_synced: false`). In beiden Fällen ist die Erinnerung für die Volltextsuche verfügbar, aber nicht für die semantische Suche, bis die Qdrant-Synchronisation wiederhergestellt ist, und das Erreichen dieses Pfads protokolliert eine strukturierte `degraded_write`-Warnung.

---

### Automatisches Taggen

Die meisten Schreibvorgänge tragen keine aufruferseitigen Tags, wodurch der
`tags`-Filter bei `recall`/`search` und die 2×-Gewichtung von Tag-Treffern bei der
Volltextsuche ins Leere laufen. Wenn `pipeline.auto_tag_enabled` `true` ist
(Standard), führt die Schreibpipeline einen deterministischen, abhängigkeitsfreien
Extraktor über den normalisierten Inhalt jedes Kandidaten aus — kein LLM-Aufruf, kein
Netzwerkzugriff — und vereinigt die Ergebnisse mit etwaigen aufruferseitigen Tags.
Die Extraktion erfolgt vor der Dedup-Klassifizierung und ändert daher nie, ob ein
Schreibvorgang als `ADD`/`UPDATE`/`DELETE`/`NOOP` eingestuft wird.

**Extraktionskategorien** (in Prioritätsreihenfolge — höher priorisierte Kategorien
bleiben erhalten, falls die kombinierte Tag-Menge gekürzt werden muss):

1. **Code-artige Tokens** — Markdown-Inline-Code-Spans (`` `useEffect` ``) sowie
   camelCase-/PascalCase-/`snake_case`-/gepunktete Bezeichner (`extractionEnabled`,
   `search.ranking.enabled`), mit einer Mindestlänge von 5 Zeichen, um kurze
   zufällige Treffer auszuschließen.
2. **Dateipfade** — durch Schrägstriche getrennte Pfade mit erkannter Endung
   (`src/pipeline/index.ts`) sowie eine feste Menge bekannter Dateinamen
   (`package.json`, `README.md`, `Dockerfile`, ...), die auch ohne Verzeichnisangabe
   erkannt werden.
3. **Repo-Kurzformen** — zweiteilige `owner/repo`-artige Tokens, deren letztes
   Segment keine erkannte Dateiendung trägt (`bhgbrain/core`); trägt das letzte
   Segment eine Endung, wird der Token stattdessen als Dateipfad eingestuft.
4. **@-Erwähnungen** — `@handle`-artige Tokens, denen kein Wortzeichen unmittelbar
   vorausgeht, unter Ausschluss von E-Mail-Adressen (`jsmith@example.com` erzeugt
   keinen Erwähnungs-Tag).

**Slugifizierung:** Jeder erkannte Token wird so normalisiert, dass er unverändert
dem `TagSchema` (`^[a-zA-Z0-9-]+$`, max. 100 Zeichen) genügt — kleingeschrieben, ein
führendes `@` wird auf das Präfix `at-` abgebildet (sodass `@jsmith` zu `at-jsmith`
wird, statt mit einem einfachen Wort-Tag zu kollidieren), jede Folge anderer Zeichen
wird zu einem einzelnen `-` zusammengefasst, führende/nachgestellte `-` werden
entfernt und auf 100 Zeichen gekürzt. Kandidaten, die nach der Slugifizierung kürzer
als 2 Zeichen sind, werden verworfen. Beispiele: `src/pipeline/index.ts` →
`src-pipeline-index-ts`, `bhgbrain/core` → `bhgbrain-core`, `` `useEffect` `` →
`useeffect`.

**Zusammenführung und Obergrenzen:** Automatisch abgeleitete Tags werden dedupliziert
und mit aufruferseitigen Tags vereinigt (`aufruferseitige Tags ∪ automatische Tags`,
aufruferseitige Tags stehen immer zuerst), dann auf die bestehende Obergrenze von 20
Tags pro Erinnerung gekürzt — beim Kürzen werden immer zuerst automatisch abgeleitete
Tags entfernt, nie ein aufruferseitiger. Bei `UPDATE` fließen automatisch abgeleitete
Tags genau wie jeder andere Kandidaten-Tag in die bestehende Tag-Zusammenführung ein.

| Konfigurationsfeld | Standard | Bedeutung |
|---|---|---|
| `pipeline.auto_tag_enabled` | `true` | Abschalter. `false` stellt exakt das Verhalten vor dieser Funktion wieder her: Die Kandidaten-Tags entsprechen genau der aufruferseitigen `tags`-Eingabe. |
| `pipeline.auto_tag_max_per_memory` | `6` | Obergrenze für automatisch abgeleitete Tags pro Erinnerung, angewendet vor der Zusammenführung mit aufruferseitigen Tags. |

Keine Schema- oder Speicheränderungen: Automatisch abgeleitete Tags werden als
gewöhnliche Einträge im `tags`-Array gespeichert — dieselbe Spalte, dieselbe
2×-Volltextgewichtung, derselbe `tags`-Filter-Pushdown bei `recall`/`search`.
`import` und `remember` laufen beide über dieselbe Schreibpipeline und profitieren
daher ohne separate Verdrahtung.

**Bekannte Ungenauigkeit:** Die musterbasierte Extraktion taggt gelegentlich
gewöhnlichen großgeschriebenen Fließtext oder Markennamen, die zufällig
camelCase-/PascalCase-artig geformt sind (z. B. `GitHub` → `github`) — dies wird als
inhärente Eigenschaft eines deterministischen v1-Extraktors akzeptiert, nicht als
semantisches Verständnis; nutzen Sie die `remove`-Aktion des `tag`-Tools, um
Ausreißer zu korrigieren, oder setzen Sie `pipeline.auto_tag_enabled: false`, um die
Extraktion vollständig zu deaktivieren.

---

### Inhaltsherkunft

Die Felder `origin`/`confidence` von `remember` erlauben es, festzuhalten, *woher der
Inhalt einer Erinnerung stammt* und *wie sehr ihm vertraut werden soll* — zu
unterscheiden von `embedding_model` (siehe [Migration des
Einbettungsmodells](#migration-des-einbettungsmodells)), das festhält, welches
Einbettungsmodell den *Vektor* erzeugt hat, nicht woher die Aussage stammt.

- **`origin`** (`{ session_id?, tool?, repo?, branch? }`, alle Felder optionale
  Freitext-Strings) identifiziert die Sitzung/das Tool/das Repository/den Branch, aus
  dem eine Erinnerung stammt. `null`, wenn der Aufrufer nichts angibt — der
  Normalfall, und immer der Fall bei Erinnerungen, die vor Einführung dieses Feldes
  geschrieben wurden. Wird nicht automatisch aus dem MCP-Transport abgeleitet: es
  gibt keine standardisierte Sitzungs-/Tool-Identität über Clients hinweg (Claude
  CLI, Codex, Gemini, ...), daher ist dies ausschließlich vom Aufrufer anzugeben.
- **`confidence`** (`number`, `[0, 1]`) gibt an, wie sehr dem Inhalt einer Erinnerung
  vertraut werden soll. Lässt ein `remember`-Aufruf dies weg, wird der Standardwert
  pro `source` aus `pipeline.default_confidence` verwendet (Konfiguration, Standard
  `cli: 1.0, api: 1.0, agent: 0.7, import: 0.5`) — eine explizite Nutzeraussage erhält
  standardmäßig volles Vertrauen, eine Schlussfolgerung eines Agenten standardmäßig
  weniger. Bei einem Dedup-`UPDATE` wird `confidence` über `max(bestehend, neu)`
  zusammengeführt (eine erneute Bestätigung senkt das Vertrauen nie, dieselbe Regel
  wie bei `importance`); `origin` wird nur ersetzt, wenn der eingehende Aufruf eine
  Herkunft angibt, andernfalls bleibt die bestehende Herkunft erhalten.

Beide Felder werden auf jedem Lesepfad zurückgegeben, der bereits Erinnerungsdatensätze
liefert — `recall`, `search`, `memory://{id}`, `memory://list` — kein neues Tool, keine
neue Ressource. Beispiel für einen `remember`-Aufruf:

```json
{
  "content": "The user said the deploy window is Tuesdays 2-4pm UTC.",
  "origin": { "session_id": "sess-abc123", "tool": "claude-code", "repo": "BHGBrain", "branch": "main" },
  "confidence": 1.0
}
```

| Konfigurationsfeld | Standard | Bedeutung |
|---|---|---|
| `pipeline.default_confidence.cli` | `1.0` | Standard-`confidence` für `source: "cli"`-Schreibvorgänge ohne Angabe. |
| `pipeline.default_confidence.api` | `1.0` | Standard-`confidence` für `source: "api"`-Schreibvorgänge ohne Angabe. |
| `pipeline.default_confidence.agent` | `0.7` | Standard-`confidence` für `source: "agent"`-Schreibvorgänge ohne Angabe. |
| `pipeline.default_confidence.import` | `0.5` | Standard-`confidence` für `source: "import"`-Schreibvorgänge ohne Angabe. |

---

### Inhaltsnormalisierung

Vor der Prüfsummenbildung, Einbettung oder Speicherung durchläuft jeder Inhalt die Normalisierungspipeline:

1. **Entfernung von Steuerzeichen:** ASCII-Steuerzeichen (0x00–0x08, 0x0B, 0x0C, 0x0E–0x1F, 0x7F) werden entfernt. Zeilenvorschub (0x0A) und Wagenrücklauf (0x0D) bleiben erhalten.

2. **CRLF-Normalisierung:** `\r\n` → `\n`

3. **Entfernung abschließender Leerzeichen:** Leerzeichen und Tabulatoren am Zeilenende werden entfernt.

4. **Zusammenfassung übermäßiger Leerzeilen:** Drei oder mehr aufeinanderfolgende Zeilenumbrüche werden auf zwei reduziert.

5. **Trimmung führender/abschließender Leerzeichen:** Der gesamte String wird getrimmt.

6. **Geheimnis-Erkennung:** Vor der Speicherung wird der Inhalt auf Muster für gängige Anmeldedaten-Formate geprüft:
   - `api_key=...`, `secret=...`, `token=...`, `password=...`
   - AWS-Zugriffsschlüssel-IDs (`AKIA...`)
   - GitHub Personal Access Tokens (`ghp_...`)
   - OpenAI API-Schlüssel (`sk-...`)
   - PEM-Private-Keys (`-----BEGIN ... PRIVATE KEY-----`)

   Wenn ein Geheimnis erkannt wird, wird der Schreibvorgang mit `INVALID_INPUT` **abgelehnt**:
   > `Content appears to contain credentials or secrets. Memory rejected for safety.`

7. **Zusammenfassungsgenerierung:** Die erste Zeile des normalisierten Inhalts wird als Zusammenfassung extrahiert (bei mehr als 120 Zeichen mit `...` gekürzt). Die Zusammenfassung wird in SQLite gespeichert und für die einfache Anzeige ohne Abruf des vollständigen Inhalts verwendet.

---

### Wichtigkeitsbewertung

Jede Erinnerung hat ein Feld `importance` – ein Float-Wert von 0.0 bis 1.0.

**Standard:** `0.5`, wenn nicht vom Aufrufer angegeben.

**Verwendung:**
- Bei Deduplizierungs-UPDATE-Zusammenführungen wird die Wichtigkeit auf `max(vorhandene, neue)` gesetzt – Wichtigkeit steigt durch Zusammenführungen nur.
- Stale-Erinnerungskandidaten (vom Konsolidierungsdurchgang markiert) müssen `importance < 0.5` haben und keine Kategorie, um für den Stale-Markierungsdurchgang in Frage zu kommen. Dies schützt hochwertige Erinnerungen vor der Stale-Markierung.
- Zukünftige LLM-basierte Extraktion kann Wichtigkeit basierend auf Inhaltsanalyse zuweisen.

**Wichtigkeit setzen:**
Übergeben Sie `importance` explizit im Tool `remember`. Werte reichen von `0.0` (sehr geringer Wert, sollte aggressiv verfallen) bis `1.0` (kritisch, sollte erhalten bleiben).

```json
{
  "content": "Our HIPAA BAA requires all PHI to be encrypted at rest using AES-256",
  "type": "semantic",
  "tags": ["compliance", "hipaa", "security"],
  "importance": 0.9,
  "retention_tier": "T0"
}
```

---

### Kategorien – Persistente Richtlinien-Slots

Kategorien sind ein spezieller Speichermechanismus für persistenten, immer eingebetteten Richtlinienkontext. Im Gegensatz zu regulären Erinnerungen (die über semantische Suche abgerufen werden) ist Kategorieninhalt immer im Payload der Ressource `memory://inject` enthalten.

Kategorien sind für Informationen konzipiert, die immer im Kontextfenster der KI vorhanden sein sollen: Unternehmenswerte, Architekturprinzipien, Codierungsstandards und ähnliche dauerhaft gültige Richtlinien.

#### Kategorie-Slots

Jede Kategorie wird einem von vier benannten Slots zugewiesen:

| Slot | Zweck | Beispiele |
|---|---|---|
| `company-values` | Kernprinzipien, Unternehmenskultur, Markenstimme | „Wir priorisieren Sicherheit über Geschwindigkeit", „Keine PII in Logs speichern" |
| `architecture` | Systemarchitektur, Komponententopologie, wichtige Designentscheidungen | Service-Map, API-Verträge, Technologieentscheidungen |
| `coding-requirements` | Codierungsstandards, Konventionen, erforderliche Muster | „Immer async/await verwenden", „Zod für alle Validierungen verwenden", Namenskonventionen |
| `custom` | Alles andere, das dauerhaften Kontext verdient | Projektspezifische Regeln, Disambiguierungsleitfäden, Entitätskarten |

#### Kategorienverhalten

- Kategorien sind **immer T0** – sie laufen nie ab, verfallen nie und können nicht durch das Aufbewahrungssystem bereinigt werden.
- Kategorieninhalt wird als Volltext in SQLite gespeichert (nicht in Qdrant eingebettet).
- Im Payload von `memory://inject` wird Kategorieninhalt vor allen regulären Erinnerungen vorangestellt.
- Kategorien unterstützen Revisionen – wenn Sie eine Kategorie mit `category set` aktualisieren, erhöht sich der Zähler `revision`.
- Kategorienamen müssen eindeutig sein. Sie können mehrere Kategorien pro Slot haben (z. B. `"api-contracts"` und `"database-schema"` beide im Slot `"architecture"`).
- Kategorieninhalt kann bis zu 100.000 Zeichen umfassen.

#### Kategorien verwalten

```json
// Alle Kategorien auflisten
{ "action": "list" }

// Eine bestimmte Kategorie abrufen
{ "action": "get", "name": "api-contracts" }

// Kategorie erstellen oder aktualisieren
{
  "action": "set",
  "name": "coding-standards",
  "slot": "coding-requirements",
  "content": "## Coding Standards\n\n- Use TypeScript strict mode\n- All functions must have JSDoc comments\n- Tests required for all public APIs"
}

// Kategorie löschen
{ "action": "delete", "name": "coding-standards" }
```

---

### Verfall, Bereinigung und Archivierung

#### Hintergrund-Bereinigung

Der Server führt einen geplanten Bereinigungsauftrag aus (Standard: täglich um 2:00 Uhr UTC, konfigurierbar über `retention.cleanup_schedule` als Cron-Ausdruck; deaktivierbar mit `retention.scheduled_cleanup_enabled: false`). Er läuft über denselben Codepfad wie der manuelle Befehl `bhgbrain gc`, sodass geplante und manuelle Läufe sich identisch verhalten.

**Bereinigungsphasen:**

1. **Abgelaufene Erinnerungen identifizieren:** SQLite nach allen Erinnerungen abfragen, bei denen `decay_eligible = true` UND `expires_at < now()`. Nur `T2`/`T3` sind für direktes Archivieren-und-Löschen berechtigt:
   - `T0` ist immer ausgeschlossen (T0 ist nie verfallsberechtigt).
   - `T1` wird nie direkt gelöscht. Abgelaufene oder `review_due`-überfällige `T1`-Erinnerungen werden stattdessen im GC-Ergebnis als **Review-Kandidaten** ausgewiesen, damit ein Operator entscheiden kann, ob sie befördert, neu gespeichert oder manuell gelöscht werden — oder sie über MCP mit `review_list` auflisten und mit dem Tool `review` (`action: "keep"` / `"archive"`; siehe [MCP-Tools-Referenz](#mcp-tools-referenz)) disponieren.

2. **Vor dem Löschen archivieren (wenn aktiviert):** Für jeden `T2`/`T3`-Kandidaten wird ein Zusammenfassungsdatensatz in die Tabelle `memory_archive` geschrieben und ein eigenständiges `ARCHIVE`-Audit-Ereignis protokolliert:

   ```sql
   memory_archive {
     id            INTEGER (autoincrement)
     memory_id     TEXT    -- original memory UUID
     summary       TEXT    -- the memory's summary text
     tier          TEXT    -- tier it was in when deleted
     namespace     TEXT    -- namespace it belonged to
     created_at    TEXT    -- original creation timestamp
     expired_at    TEXT    -- when cleanup ran
     access_count  INTEGER -- total accesses during lifetime
     tags          TEXT    -- JSON array of tags
   }
   ```

   Schlägt die Archivierung einer Erinnerung fehl, wird diese Erinnerung von der Löschung ausgenommen (bei aktivierter Archivierung wird nie ohne dauerhaften Archivdatensatz gelöscht) und der Lauf als degradiert gemeldet, statt abzubrechen oder eine Ausnahme zu werfen.

3. **Aus Qdrant löschen:** Alle abgelaufenen Punkt-IDs stapelweise aus den jeweiligen Qdrant-Sammlungen löschen.

4. **Aus SQLite löschen:** Abgelaufene Zeilen aus den Tabellen `memories` und `memories_fts` entfernen.

5. **Audit-Protokoll:** Jede bestätigte Löschung wird in der Tabelle `audit_log` mit `operation: FORGET` und `client_id: "system"` aufgezeichnet. Archivierung, Beförderung, T0-Revision und Archiv-Wiederherstellung erhalten jeweils einen eigenen Operationscode (`ARCHIVE`, `PROMOTE`, `REVISE`, `RESTORE`) statt in generischen `ADD`/`UPDATE`/`FORGET`-Einträgen zu verschwinden — jedes Lifecycle-Übergangsereignis trägt in der Spalte `details` eine JSON-Nutzlast `{memory_id, prior_tier, new_tier, actor, timestamp, action}`.

6. **Kompaktierung (schwellenwertgesteuert, nicht pro Löschung):** Für jeden Namespace/Collection-Bereich, in dem dieser Lauf gelöscht hat, wird der Qdrant-Segmentoptimierer über `optimizers_config.deleted_threshold` zur Freigabe von Speicherplatz angestoßen, sobald der Anteil gelöschter Vektoren `retention.compaction_deleted_threshold` überschreitet.

7. **Bereinigung der Verlaufstabellen:** `audit_log` (die neuesten `retention.audit_log_max_entries` Zeilen nach Zeitstempel) und `memory_revisions` (die höchsten `retention.revisions_per_memory_max` Revisionen pro Erinnerung) werden auf ihre konfigurierten Obergrenzen zurückgeschnitten — beide nur-anfügenden Tabellen würden sonst unbegrenzt wachsen. `null` bei einer der beiden Grenzen deaktiviert die jeweilige Bereinigung. Bei einem Trockenlauf entfällt dieser Schritt vollständig. Die bereinigten Anzahlen werden als `audit_pruned`/`revisions_pruned` im GC-Ergebnis gemeldet und im `retention_gc`-Ereignis protokolliert.

8. **Flush:** SQLite wird nach allen Löschungen atomar auf die Festplatte geschrieben.

9. **Gesundheitssignal:** Ist während eines Laufs ein Archivierungs- oder Löschschritt fehlgeschlagen, wird das Ergebnis gespeichert und erscheint bis zum nächsten sauberen GC-Lauf als degradierte `retention`-Komponente in `health://status`.

Ein GC-Lauf — manuell oder geplant — wirft nie eine Ausnahme an seinen Aufrufer: Unerwartete Fehler werden abgefangen, die laufende Lifecycle-Sperre wird immer freigegeben, und das Ergebnis wird als `degraded: true` mit dem bereits abgeschlossenen Arbeitsstand gemeldet.

#### T0-Revisionsverlauf

Wenn eine T0 (grundlegende) Erinnerung über das Tool `remember` aktualisiert wird (was den UPDATE-Deduplizierungspfad auslöst), wird der vorherige Inhalt vor Anwendung der Aktualisierung in die Tabelle `memory_revisions` gespeichert:

```sql
memory_revisions {
  id         INTEGER (autoincrement)
  memory_id  TEXT    -- the T0 memory's UUID
  revision   INTEGER -- incrementing revision number
  content    TEXT    -- full prior content
  updated_at TEXT    -- when the update occurred
  updated_by TEXT    -- client_id that performed the update
}
```

Nur T0-Erinnerungen haben einen Revisionsverlauf. Die Vektoreinbettung in Qdrant spiegelt immer nur den aktuellen Inhalt wider.

Der Revisionsverlauf ist über das Tool `revisions_list` oder die Ressource `memory://{id}/revisions` lesbar, neueste zuerst. `revisions` (`action: "revert"`) stellt den Inhalt einer Erinnerung auf eine gewählte vorherige Revision zurück — mit erneutem Embedding, erneutem Upsert des Vektors und dem Anhängen (nicht Überschreiben) des Reverts selbst als neuer Verlaufseintrag — und protokolliert ein `REVISE`-Audit-Ereignis mit der Quellrevision. Siehe [MCP-Tools-Referenz](#mcp-tools-referenz) und [MCP-Ressourcen](#mcp-ressourcen).

#### Stale-Markierung (Konsolidierungsdurchgang)

Der Befehl `bhgbrain gc --consolidate` (oder `RetentionService.runConsolidation()`) führt einen sekundären Durchgang durch, der Erinnerungen als **Stale**-Kandidaten markiert:

- Jede Erinnerung, auf die in den letzten `retention.decay_after_days` (Standard 180) Tagen nicht zugegriffen wurde, wird als Stale-Kandidat markiert.
- Nur Erinnerungen mit `importance < 0.5` und ohne Kategorie sind berechtigt.
- Stale-Erinnerungen werden nicht sofort gelöscht; sie werden zu Kandidaten für den nächsten GC-Bereinigungszyklus.

#### Archivsuche und Wiederherstellung

Gelöschte Erinnerungen (wenn `archive_before_delete: true`) können über die CLI eingesehen und wiederhergestellt werden:

```bash
bhgbrain archive list                 # Kürzlich archivierte Erinnerungen auflisten
bhgbrain archive search <query>       # Archiv per Text durchsuchen
bhgbrain archive restore <memory_id>  # Eine archivierte Erinnerung wiederherstellen
```

**Wiederherstellungssemantik:** Eine wiederhergestellte Erinnerung wird als **neue** Erinnerung (auf ihrer ursprünglichen Stufe) aus dem archivierten Zusammenfassungstext neu erstellt. Der ursprüngliche Inhalt (wenn er länger als die Zusammenfassung war) kann nicht wiederhergestellt werden – das Archiv speichert nur die 120-Zeichen-Zusammenfassung. Die wiederhergestellte Erinnerung erhält neue Zeitstempel und eine neue UUID und wird in Qdrant neu eingebettet. Das CLI-`archive restore` löscht zusätzlich die Archivzeile nach der Wiederherstellung.

MCP-Clients haben einen entsprechenden Pfad: Der Parameter `include_archived` des `search`-Tools findet archivierte Erinnerungen per Zusammenfassungs-/Tag-Begriffsabgleich — jeder durch Leerzeichen getrennte Suchbegriff muss unabhängig auf die gespeicherte Zusammenfassung oder die Tags passen (markiert mit `archived: true`, nie als Zugriff protokolliert) — und die `restore`-Aktion des `review`-Tools erstellt eine aktive Erinnerung aus einem Archiveintrag neu — markiert mit `restored-from-archive`, wobei die Archivzeile (anders als beim CLI-Pfad) **beibehalten** wird, sodass ihr Ursprung nachvollziehbar bleibt. Siehe [MCP-Tools-Referenz](#mcp-tools-referenz).

---

### Gedächtnis-Destillation

<a id="gedächtnis-destillation"></a>

Ein geplanter "Schlaf"-Auftrag, der Cluster verwandter, noch aktiver `T2`/`T3`-
`episodischer` Erinnerungen in eine einzige dauerhafte `T1`-`semantische` Erinnerung
verwandelt — z. B. werden fünf einzelne Erinnerungen wie "per GitHub Actions
deployt", "CI auf Actions umgestellt", "Actions-Runner auf node20 festgelegt" zu
einer Erinnerung: "wir deployen per GitHub Actions." **Standardmäßig deaktiviert**
(`retention.distillation.enabled: false`) — dies ist die einzige BHGBrain-Funktion,
die einen ausgehenden LLM-Aufruf tätigt, und das Archivieren der Quellen verliert
deren vollständigen Inhalt unwiderruflich, daher erfordert sie bewusstes Opt-in.

**Aktivierung:**

1. `retention.distillation.enabled: true` in `config.json` setzen.
2. Einen Extraktions-API-Schlüssel bereitstellen: `pipeline.extraction_model_env`
   (Standard `BHGBRAIN_EXTRACTION_API_KEY`) muss auf eine gesetzte
   Umgebungsvariable verweisen — keine neue Umgebungsvariable wird eingeführt;
   die Destillation nutzt denselben bereits für `pipeline.extraction_enabled` und
   `search.rerank` dokumentierten Schlüssel.

**Funktionsweise (bei jedem geplanten Lauf oder `bhgbrain distill`):**

1. **Clustern:** Für jeden Namensraum/jede Sammlung mit `T2`/`T3`-`episodischen`
   Erinnerungen werden deren Vektoren aus Qdrant geladen und Erinnerungen mit
   Cosinus-Ähnlichkeit `≥ retention.distillation.similarity_threshold` (Standard
   `0.85`) per Greedy-Union-Find zu zusammenhängenden Komponenten vereinigt.
   Cluster kleiner als `min_cluster_size` (Standard `3`) bleiben unangetastet;
   Cluster größer als `max_cluster_size` (Standard `20`) werden in Blöcke dieser
   Größe aufgeteilt. Höchstens `max_clusters_per_run` (Standard `10`) Cluster —
   die größten zuerst — werden pro Lauf verarbeitet.
2. **Destillieren:** Für jeden qualifizierenden Cluster werden die Inhalte seiner
   Mitglieder (älteste zuerst) in einem einzigen Chat-Completion-Aufruf an das
   konfigurierte `pipeline.extraction_model` gesendet, mit der Bitte um eine
   einzige konsolidierte Tatsache. Bei widersprüchlichen Quellen bittet der
   Prompt das Modell, die zuletzt aktualisierte zu bevorzugen — eine
   Abmilderung, keine Entailment-basierte Widerspruchserkennung. Ein Cluster
   wird **übersprungen** (nie ein harter Fehlschlag des Auftrags), wenn kein
   API-Schlüssel konfiguriert ist oder der LLM-Aufruf fehlschlägt; Übersprünge
   werden nach Grund gezählt (`no_key` / `llm_error`).
3. **Schreiben:** Die konsolidierte Tatsache wird über dieselbe `remember`-
   Schreib-Pipeline geschrieben, die jede andere Erinnerung durchläuft —
   Prüfsummen-Deduplizierung, Einbettung, Audit-Protokollierung — mit
   `source: "distillation"`, `type: "semantic"`, `retention_tier: "T1"` und
   `derived_from`, gesetzt auf die Quell-IDs des Clusters. Ein Cluster, der sich
   nach einem vorherigen Destillationslauf erneut bildet, **aktualisiert** die
   frühere destillierte Erinnerung (über den normalen Dedup-Pfad), statt ein
   Duplikat zu erzeugen.
4. **Quellen archivieren:** Erst nachdem die destillierte Erinnerung nachweislich
   dauerhaft geschrieben wurde, werden die Quellerinnerungen des Clusters über
   denselben `memory_archive`-Pfad wie GC archiviert und gelöscht, mit einem
   eigenen `DISTILL`-Audit-Eintrag (`action: "distill"`), der sowohl auf die neue
   Erinnerungs-ID als auch auf die archivierten Quell-IDs verweist. Schlägt das
   Archivieren/Löschen nach einem erfolgreichen destillierten Schreibvorgang
   fehl, wird dieser **nicht** zurückgerollt — die Quellen bleiben aktiv und der
   Lauf wird als degradiert gemeldet (eine weiterhin aktive Quelle ist
   unbedenklich: ein späterer Lauf kann sie erneut clustern, und der Dedup-Pfad
   aktualisiert statt zu duplizieren).

```bash
bhgbrain distill                      # Destillation ausführen
bhgbrain distill --dry-run            # Kandidaten-Cluster (IDs + Zusammenfassungen) anzeigen, ohne LLM aufzurufen oder zu schreiben/archivieren
```

Das Feld `retention.distillation` von `health://status` meldet `last_run_at`,
`last_run_degraded` sowie kumulative `distilled_total`-/`skipped_total`-Zähler, und
die `bhgbrain_distill_*`-Zähler/-Histogramme folgen derselben Namenskonvention wie
`bhgbrain_gc_*` (siehe [Gesundheitszustand & Metriken](#gesundheitszustand--metriken)).

---

### Warnungen vor Ablauf

Erinnerungen, die dem Ablauf nahekommen (innerhalb von `retention.pre_expiry_warning_days` Tagen, Standard 7), werden in den Suchergebnissen markiert:

```json
{
  "id": "...",
  "content": "...",
  "retention_tier": "T2",
  "expires_at": "2026-03-22T12:00:00Z",
  "expiring_soon": true
}
```

Das Flag `expiring_soon` erscheint in:
- `recall`-Ergebnissen
- `search`-Ergebnissen
- Dem Payload der Ressource `memory://inject`

Dies ermöglicht KI-Agenten zu erkennen, wenn Erinnerungen kurz vor dem Ablauf stehen, und zu entscheiden, ob sie befördert werden sollen (durch erneutes Speichern mit einem expliziten `retention_tier: "T1"` oder `"T0"`).

---

### Ressourcenlimits und Kapazitätsbudgets

BHGBrain überwacht die Kapazität und meldet Warnungen über das Gesundheitssystem:

| Limit | Konfigurationsschlüssel | Standard | Verhalten bei Überschreitung |
|---|---|---|---|
| Maximale Gesamterinnerungen | `retention.max_memories` | 500.000 | Gesundheitsstatus meldet `degraded`; Bereinigungsauftrag priorisiert Bereinigung |
| Maximale DB-Größe | `retention.max_db_size_gb` | 2 GB | Gesundheitsstatus meldet `degraded` (überwacht, nicht durchgesetzt) |
| Warnschwelle | `retention.warn_at_percent` | 80 % | Gesundheitsstatus meldet `degraded`, wenn `Anzahl > max_memories * 0.8` |
| T1-Budget | `retention.tier_budgets.T1` | 100.000 | Gesundheitsstatus meldet `over_capacity: true`; Aufbewahrungskomponente degradiert |
| T2-Budget | `retention.tier_budgets.T2` | 200.000 | Gleich |
| T3-Budget | `retention.tier_budgets.T3` | 200.000 | Gleich |

T0 hat kein Kapazitätsbudget. Grundlegendes Wissen muss immer erhalten bleiben.

Das Feld `retention.over_capacity` des Health-Endpunkts ist `true`, wenn ein konfiguriertes Budget überschritten wird. Das Objekt `retention.counts_by_tier` zeigt die aktuelle Anzahl in jeder Stufe, die Sie mit Ihren konfigurierten Budgets vergleichen können.

---

## Suche

BHGBrain unterstützt drei Suchmodi, die unabhängig oder kombiniert verwendet werden können.

### Semantische Suche

Die semantische Suche verwendet OpenAI-Einbettungen und Qdrant-Vektorähnlichkeit (Kosinus-Distanz), um Erinnerungen zu finden, die konzeptionell ähnlich zur Abfrage sind – auch wenn sie andere Wörter verwenden.

**Funktionsweise:**
1. Der Abfragestring wird mit demselben Modell wie die gespeicherten Erinnerungen eingebettet (`text-embedding-3-small`, 1536 Dimensionen).
2. Qdrant wird nach den nächsten Nachbarn in der Zielsammlung abgefragt.
3. Qdrant wendet Payload-Filter an, um abgelaufene Erinnerungen auszuschließen: Nur Erinnerungen, bei denen `decay_eligible = false` (T0/T1) ODER `expires_at > now()`, werden zurückgegeben.
4. Ergebnisse werden nach Kosinus-Ähnlichkeitsscore sortiert (0.0–1.0, höher bedeutet ähnlicher).
5. Zugriffsmetadaten werden für jede zurückgegebene Erinnerung aktualisiert (access_count++, last_accessed, gleitende Fenster-Ablaufzeitrücksetzung).

**Wann zu verwenden:** Konzeptuelle Abfragen, Fragen zur Funktionsweise von Systemen, Abrufen von Architekturentscheidungen ohne genaue Schlüsselwörter zu kennen.

**Anforderungen:** Erfordert, dass der Einbettungsanbieter gesund ist. Gibt `EMBEDDING_UNAVAILABLE`-Fehler zurück, wenn OpenAI nicht erreichbar ist.

```json
// Semantische Suche über das search-Tool
{
  "query": "how does authentication work",
  "mode": "semantic",
  "namespace": "global",
  "limit": 10
}
```

---

### Volltextsuche

Die Volltextsuche verwendet einen echten SQLite-FTS5-Index, um Erinnerungen zu finden, die bestimmte Wörter oder Phrasen enthalten, mit englischem Stemming und BM25-Relevanzranking.

**Funktionsweise:**
1. Die Abfrage wird in Kleinbuchstaben-Terme aufgeteilt.
2. Jeder Term wird als literale Phrase gegen die FTS5-Tabelle `memories_fts` (Spalten `content`/`summary`/`tags`, Tokenizer `porter unicode61`) abgeglichen und mit `AND` verknüpft – jeder Term muss übereinstimmen, und FTS5-Syntax innerhalb eines Terms (`NEAR`, `*`, Klammern, `AND`/`OR`, Spaltenfilter) wird als reglose Literaltext behandelt statt als Operator interpretiert.
3. Der `porter`-Tokenizer wendet Stemming sowohl auf den Index als auch auf die Abfrage an, sodass ein Abfrageterm andere Flexionsformen desselben Wortes trifft (z. B. passt "runs" auf "running"; "deploy" auf "deployed") – nicht nur exakte Teilstrings.
4. Ergebnisse werden mit `bm25()` gerankt, wobei Treffer in `summary` und `tags` 2x höher gewichtet werden als Treffer in `content` (entspricht der Gewichtung vor FTS5).
5. Archivierte Erinnerungen sind ausgeschlossen (die FTS-Tabelle wird mit der Haupterinnerungstabelle synchron gehalten – archivierte Zeilen werden aus FTS entfernt).
6. Zugriffsmetadaten werden für zurückgegebene Ergebnisse aktualisiert.

**Fallback:** Wenn der laufende SQLite-Build kein `fts5`-Modul kompiliert hat (per Startup-Fähigkeitsprüfung verifiziert, nicht angenommen), fällt die Volltextsuche auf einen alten `LIKE '%term%'`-Matcher mit handgestricktem Termhäufigkeits-Rang zurück, statt einen Fehler zu werfen. Das ist sichtbar, nicht still: Die `sqlite`-Komponente von `health://status` trägt eine `message`, und beim Start wird einmalig eine `fts5_unavailable`-Warnung geloggt. Siehe [Health-Endpunkte](#health-endpunkte).

**Wann zu verwenden:** Exakte Schlüsselwortsuchen, Suche nach spezifischen Bezeichnern (Speicher-IDs, Projektnamen, Systemnamen), wenn Sie die genaue verwendete Terminologie kennen.

**Anforderungen:** Funktioniert auch wenn der Einbettungsanbieter nicht verfügbar ist (kein Qdrant für Volltextsuche erforderlich).

```json
// Volltextsuche über das search-Tool
{
  "query": "JIRA-1234 authentication",
  "mode": "fulltext",
  "namespace": "global",
  "limit": 10
}
```

---

### Hybridsuche

```mermaid
flowchart TD
    Q["Search Query"] --> P1 & P2

    subgraph Semantic["Semantic Search"]
        P1["Embed Query<br/><i>OpenAI API</i>"] --> QD["Qdrant<br/>Vector Search"]
        QD --> SR["Ranked Results<br/><i>by cosine similarity</i>"]
    end

    subgraph Fulltext["Fulltext Search"]
        P2["Tokenize Query"] --> FTS["SQLite FTS5<br/>MATCH + porter stemming"]
        FTS --> FR["Ranked Results<br/><i>by BM25</i>"]
    end

    SR --> RRF["RRF Fusion<br/><i>semantic: 0.7 / fulltext: 0.3</i>"]
    FR --> RRF
    RRF --> RANK["Composite Ranking<br/><i>relevance x importance/access/decay prior</i>"]
    RANK --> TOP["Return Top N Results"]
    TOP --> TRACK["Update Access Tracking<br/><i>count++, sliding window reset</i>"]

    classDef search fill:#4a90d9,stroke:#2c5f8a,color:#fff
    classDef fusion fill:#8b5cf6,stroke:#6d3fc4,color:#fff
    classDef result fill:#5ba85b,stroke:#3d7a3d,color:#fff

    class P1,QD,SR,P2,FTS,FR search
    class RRF,RANK fusion
    class TOP,TRACK result
```

Die Hybridsuche kombiniert semantische und Volltextergebnisse mit **Reciprocal Rank Fusion (RRF)**, einem rangbasierten Fusionsalgorithmus, der robust gegenüber Score-Skalenunterschieden zwischen den beiden Retrievalsystemen ist.

**Funktionsweise:**
1. Sowohl semantische Suche als auch Volltextsuche werden unabhängig ausgeführt (wo möglich parallel).
2. Jede Methode ruft bis zu `limit * 2` Kandidaten ab.
3. RRF-Fusion kombiniert die sortierten Listen:

   ```
   RRF_score(Element) = (semantic_weight / (K + semantischer_Rang))
                      + (fulltext_weight  / (K + Volltext_Rang))
   ```
   
   Wobei `K = 60` (Standard-RRF-Konstante), `semantic_weight = 0.7`, `fulltext_weight = 0.3` (konfigurierbar über `search.hybrid_weights`).

4. Elemente, die nur in einer Liste erscheinen, erhalten `0` Beitrag von der anderen.
5. Die zusammengeführte Liste wird nach RRF-Score (absteigend) sortiert.
6. **Composite Ranking** (siehe unten) wird auf die Ergebnisse jedes Modus angewendet, einschließlich dieses RRF-Scores, und die Liste wird nach dem Composite-Score neu sortiert.
7. Die Top-`limit`-Ergebnisse werden zurückgegeben.

**Graceful Degradation:** Wenn der Einbettungsanbieter nicht verfügbar ist, fällt die Hybridsuche stillschweigend auf nur-Volltext-Ergebnisse zurück, anstatt einen Fehler zu melden.

**Wann zu verwenden:** Standard für die meisten Abfragen – die Hybridsuche liefert den besten Recall, da eine Erinnerung durch semantisches Matching zurückgegeben werden kann, auch wenn die Schlüsselwörter nicht übereinstimmen, oder durch Volltext, auch wenn die Einbettung leicht abweicht.

```json
// Hybridsuche (Standardmodus)
{
  "query": "authentication JWT expiry",
  "mode": "hybrid",
  "namespace": "global",
  "limit": 10
}
```

---

### Composite Ranking

Jeder Suchmodus (`semantic`, `fulltext`, `hybrid`) sortiert seine Ergebnisse nach einem Composite-Score statt nach reiner Relevanz. Die Relevanz (Kosinus-Ähnlichkeit, FTS-Rang oder RRF-Score, je nach Modus) wird mit einem **Prior** multipliziert, der aus Signalen abgeleitet wird, die jede Erinnerung bereits trägt – `importance`, `access_count` und wie kürzlich sie aktualisiert wurde –, sodass eine oft bestätigte, als wichtig markierte oder kürzlich bearbeitete Erinnerung ein gleich relevantes, aber veraltetes Duplikat übertrifft.

```
final_score = relevance x (w_base + w_importance x importance + w_access x log1p(access_count) / log1p(access_norm))
                        x exp(-decay_per_day[tier] x age_days)
```

- `w_base` ist fest auf `1.0` gesetzt und nicht konfigurierbar.
- `age_days` wird ab `updated_at` gemessen, sodass ein `UPDATE` das effektive Alter einer Erinnerung zurücksetzt – eine gerade bearbeitete Erinnerung ist wieder "jung".
- `T0`-Erinnerungen haben standardmäßig einen `decay_per_day` von `0` und verfallen daher nie, was grundlegendem Wissen einen dauerhaften Vorteil verschafft (dies ersetzt den alten pauschalen `+0.1` T0-Bonus).
- Die Zugriffshäufigkeit wird log-gedämpft (`log1p`), sodass wenige zusätzliche Abrufe die Reihenfolge nicht dominieren können, und durch `access_norm` (Standard `50`) normalisiert, damit der Zugriffsterm größenordnungsmäßig mit dem Wichtigkeitsterm vergleichbar bleibt.

**Konfiguration** (`search.ranking` in `config.json`, siehe [Konfiguration](#konfiguration)):

| Feld | Standard | Bedeutung |
|---|---|---|
| `enabled` | `true` | Auf `false` setzen, um Composite Ranking vollständig zu deaktivieren und die reine Relevanz-Reihenfolge wiederherzustellen. |
| `w_importance` | `0.3` | Gewichtung der `importance` (0–1) einer Erinnerung. |
| `w_access` | `0.2` | Gewichtung der log-gedämpften Zugriffsanzahl. |
| `access_norm` | `50` | Normalisiert den Zugriffsanzahl-Term; größere Werte erfordern mehr Zugriffe für denselben Bonus. |
| `decay_per_day.T0` / `T1` / `T2` / `T3` | `0` / `0.002` / `0.008` / `0.02` | Pro-Stufe exponentieller Decay-Satz auf `age_days`. Der Standard für `T2` ergibt eine Halbwertszeit von etwa 87 Tagen, passend zur 90-Tage-TTL. |

**Was Composite Ranking *nicht* beeinflusst:** die rohen Felder `semantic_score` und `fulltext_score` jedes Ergebnisses sowie das Feld, auf das der `min_score`-Schwellenwert von `recall` angewendet wird (`semantic_score`) – siehe [Recall vs. Search](#recall-vs-search--unterschiede). Composite Ranking ändert die *Reihenfolge* der Ergebnisse, niemals, welche Erinnerungen die `min_score`-Schwelle passieren.

---

### Rerank

`recall` unterstützt eine optionale Stufe, die den Kandidaten-Pool vor der `min_score`-Filterung und dem Abschneiden auf `limit` mit einer LLM-Relevanzbewertung neu bewertet. Composite Ranking und MMR (oben) leiten ihre Reihenfolge vollständig aus dem Query-Embedding ab – ein grober Proxy, der das Feld zuverlässig auf ein plausibles Top-20 eingrenzt, dieses Top-20 aber häufig falsch ordnet. Reranking investiert einen zusätzlichen LLM-Aufruf pro `recall`, um Anfrage und den *Text* jedes Kandidaten gemeinsam zu bewerten – auf Kosten zusätzlicher Latenz.

**Standardmäßig deaktiviert.** Standardinstallationen führen den zusätzlichen Aufruf nie aus – `recall` bleibt bytegenau unverändert, bis `search.rerank.enabled: true` gesetzt wird.

**Reihenfolge der Ranking-Pipeline:** Relevanz → Composite-Prior → MMR-Diversitäts-Neuordnung → **Rerank** (nur `recall`) → `min_score`-Filterung und Abschneiden auf `limit`.

**Funktionsweise:**
1. Bei Aktivierung erweitert `recall` seinen abgerufenen Kandidaten-Pool auf mindestens `search.rerank.candidate_pool`.
2. Die obersten `candidate_pool`-Kandidaten (nach Score vor dem Rerank) werden zusammen mit dem Anfragetext in einem einzigen gebündelten Aufruf an das konfigurierte LLM gesendet.
3. Das LLM liefert pro Kandidat eine Relevanzbewertung im Bereich `[0, 1]`. Der `score` jedes erfolgreich bewerteten Kandidaten wird durch die geclampte Bewertung ersetzt (der Rohwert wird zusätzlich als `rerank_score` im Ergebnis bereitgestellt), und die gesamte Liste wird nach dem neuen `score` neu sortiert.
4. Jeder Kandidat, den die Antwort auslässt oder der nicht geparst werden kann, behält seinen Score von vor dem Rerank, statt verworfen zu werden.
5. `min_score` und `limit` werden anschließend genau wie zuvor angewendet – `min_score` ist auf `semantic_score` kalibriert, das Reranking nie verändert, sodass Filterung und Ergebniszugehörigkeit unabhängig davon sind, ob Reranking gelaufen ist.

**Fehler führen immer zu einem sanften Rückfall:** Ein Fehler des Providers, ein Timeout oder eine fehlerhafte Antwort fällt auf die Reihenfolge vor dem Rerank zurück – `recall` schlägt nie fehl, weil das Reranking fehlgeschlagen ist. Der Rückfall ist über den Metrik-Zähler `search_rerank_degraded` und ein strukturiertes `rerank_degraded`-Warn-Log beobachtbar.

**Nur auf `recall` beschränkt:** `search` sowie `memory://inject`/`memory://inject/{hint}` sind von der `search.rerank`-Konfiguration in diesem Release nicht betroffen.

**Konfiguration** (`search.rerank` in `config.json`, siehe [Konfiguration](#konfiguration)):

| Feld | Standard | Bedeutung |
|---|---|---|
| `enabled` | `false` | Auf `true` setzen, um die Rerank-Stufe für `recall` zu aktivieren. |
| `provider` | `"openai"` | Rerank-Provider. Aktuell der einzige unterstützte Wert. |
| `candidate_pool` | `20` | Wie viele der (bereits gerankten) Kandidaten von `recall` pro Aufruf an das LLM gesendet werden, `1`-`50`. |
| `model` | `"gpt-4o-mini"` | Für die Bewertung verwendetes Chat-Completions-Modell. |
| `model_env` | `"BHGBRAIN_RERANK_API_KEY"` | Name der Umgebungsvariable mit dem API-Schlüssel. **Kein Fallback** auf `OPENAI_API_KEY` – siehe [Umgebungsvariablen](#umgebungsvariablen). |
| `timeout_ms` | `3000` | Anfrage-Timeout; ein Timeout fällt wie jeder andere Fehler auf die Reihenfolge vor dem Rerank zurück. |

**Unabhängig von der Extraktions-Pipeline:** Reranking löst sein eigenes `search.rerank.model`/`model_env` auf und liest nie `pipeline.extraction_model`/`extraction_model_env` – es funktioniert unabhängig davon, ob `pipeline.extraction_enabled` gesetzt ist.

---

### MMR-Diversitäts-Neuordnung

`recall` und `search` (in den Modi `semantic` und `hybrid`) wenden nach dem Composite Ranking einen weiteren Neuordnungsschritt an: **Maximal Marginal Relevance (MMR)**. Composite Ranking allein kann weiterhin ein Top-K liefern, das von mehreren nahezu identischen Erinnerungen dominiert wird – zwei Fakten mit einer Kosinus-Ähnlichkeit von 0,85 etwa überstehen beide die Schreibzeit-Deduplizierung (die nur ≥ 0,92 zusammenführt) und landen beide gemeinsam nahe der Spitze. MMR tauscht einen konfigurierbaren Anteil der Top-Relevanz gegen Diversität, sodass die zurückgegebene Seite ihre Plätze auf *unterschiedliche* Fakten verteilt.

**Reihenfolge der Ranking-Pipeline:** Relevanz (Kosinus / FTS-Rang / RRF) → Composite-Prior (Wichtigkeit/Zugriff/Decay) → **MMR-Diversitäts-Neuordnung** → nachgelagerte `min_score`-/Typ-/Tag-Filterung und Kürzung auf das `limit` des Aufrufers.

**Funktionsweise:**
1. `recall`/`search` holen einen größeren Kandidatenpool als `limit`, damit tatsächlich Spielraum zur Diversifizierung besteht.
2. Der Composite-Score jedes Kandidaten wird über den abgerufenen Pool min-max-normalisiert, sodass `lambda` unabhängig davon dasselbe bedeutet, ob die Pool-Scores kosinus-skaliert (semantischer Modus) oder RRF-skaliert sind (hybrider Modus, typischerweise um zwei Größenordnungen kleiner).
3. Ausgehend vom höchstbewerteten Kandidaten wählt MMR gierig den nächsten Kandidaten, der `lambda * normalisierte_relevanz - (1 - lambda) * max_ähnlichkeit_zu_bereits_ausgewählten` maximiert, wobei Ähnlichkeit die Kosinus-Ähnlichkeit zu jedem bereits ausgewählten Kandidaten mit Vektor ist.
4. Dies ist eine **Neuordnung des gesamten Pools, niemals eine Kürzung** – jeder abgerufene Kandidat ist danach noch vorhanden, nur neu angeordnet. `min_score`, Typ-/Tag-Filterung und die Kürzung auf `limit` laufen alle nachgelagert ab, mechanisch unverändert, sodass eine `min_score`-Schwelle niemals zu wenige Ergebnisse liefern kann, nur weil MMR zuvor gelaufen ist.
5. Kandidaten ohne Vektor (z. B. ein reiner Volltext-Treffer im hybriden Modus) werden nie bestraft und können andere nie bestrafen – sie tragen mit Ähnlichkeit `0` bei.

**Der Volltextmodus ist nicht betroffen:** `mode: 'fulltext'` führt keine Vektoren, gegen die diversifiziert werden könnte, daher läuft MMR nie, unabhängig von `search.mmr.enabled`.

**Konfiguration** (`search.mmr` in `config.json`, siehe [Konfiguration](#konfiguration)):

| Feld | Standard | Bedeutung |
|---|---|---|
| `enabled` | `true` | Auf `false` setzen, um MMR vollständig zu deaktivieren und exakt die reine Composite-Relevanz-Reihenfolge wiederherzustellen. |
| `lambda` | `0.7` | Abwägung zwischen Relevanz und Diversität, `0`–`1`. Nahe `1` nähert sich der reinen Composite-Relevanz-Reihenfolge an; nahe `0` bevorzugt Unähnlichkeit zwischen Kandidaten gegenüber Relevanz. |
| `candidate_pool_multiplier` | `3` | Erweitert den aus dem Store abgerufenen Pool auf `limit * candidate_pool_multiplier`, wenn MMR anwendbar ist, und schafft so echten Diversifizierungsspielraum über das `limit` des Aufrufers hinaus. |
| `candidate_pool_cap` | `50` | Obergrenze für die Größe des erweiterten Pools, unabhängig von `limit * candidate_pool_multiplier`. |

**Nicht dasselbe wie die Nahdublikat-Unterdrückung von `memory://inject/{hint}`:** Diese Resource-Vorlage (siehe [MCP-Ressourcen](#mcp-ressourcen)) verfügt bereits über einen eigenen, separaten Nahdublikat-Mechanismus – eine harte Schwellenwert-Verwerfung (die `deduplication.similarity_threshold`, Standard `0.92`, wiederverwendet) statt des kontinuierlichen Relevanz-/Diversitäts-Kompromisses von MMR. Beide sind absichtlich unabhängig: Die `search.mmr`-Konfiguration hat keine Auswirkung auf `memory://inject/{hint}` und umgekehrt.

---

### Multi-Query-Expansion

`recall` und `search` (in den Modi `semantic` und `hybrid`) embedden und durchsuchen mehr als eine Repräsentation der Anfrage, nicht nur den wörtlichen String. Eine umgangssprachliche Anfrage wie "wie deployen wir" kann so weit von einer Erinnerung entfernt embeddet werden, die als "Deployment läuft über `docker-compose up -d`" formuliert ist, dass die Kosinus-Ähnlichkeit unter `min_score` fällt – obwohl die Erinnerung die Frage eindeutig beantwortet. Multi-Query-Expansion erweitert den für einen einzelnen Aufruf durchsuchten Kandidatenpool, sodass eine solche Erinnerung trotzdem auftaucht.

**Reihenfolge der Ranking-Pipeline:** Query-Expansion (Varianten-Embed/-Suche + Merge) → Relevanz (Kosinus / FTS-Rang / RRF) → Composite-Prior → MMR-Diversitäts-Neuordnung → nachgelagerte `min_score`-/Typ-/Tag-Filterung und Kürzung auf das `limit` des Aufrufers. Query-Expansion verändert nur, welche Kandidaten in die Pipeline eintreten; jede nachfolgende Stufe bleibt im Mechanismus unverändert.

**Zwei unabhängig aktivierbare Phasen:**

1. **Stoppwort-bereinigte Variante (standardmäßig an, kein Modell).** Zusätzlich zur Originalanfrage wird eine deterministische Variante mit einer kleinen, festen Menge englischer Stoppwörter embeddet und durchsucht (z. B. "how do we deploy" → "deploy"), sofern sie sich vom Original unterscheidet und nicht leer ist. Eine reine Stoppwort-Anfrage ("is it") oder eine bereits nur aus Inhaltswörtern bestehende Anfrage ("deploy production") erzeugt keine zusätzliche Variante. Beide Embeddings laufen über einen gebündelten `embedBatch`-Aufruf, sodass diese Phase nur eine zusätzliche Qdrant-Anfrage kostet, nicht einen zusätzlichen Embedding-API-Aufruf.
2. **LLM-Paraphrase / HyDE (standardmäßig aus, modellabhängig).** Wenn `search.query_expansion.llm_paraphrase.enabled` auf `true` steht *und* sich ein API-Schlüssel auflösen lässt (aus `pipeline.extraction_model_env`, mit Fallback auf `OPENAI_API_KEY`), erzeugt ein Chat-Completion-Aufruf 1–3 zusätzliche Varianten – entweder umformulierte Paraphrasen der Anfrage (`mode: "paraphrase"`, Standard) oder eine hypothetische Antwort-Passage, die stattdessen embeddet wird (`mode: "hyde"`). HyDE kann den Recall verbessern, riskiert aber, das Embedding in Richtung halluzinierter Details (Tool-Namen, Zahlen) zu ziehen, die in der Anfrage nie erwähnt wurden – daher ist es optional statt Standard. Jeder Fehlschlag – fehlender Schlüssel, Nicht-2xx-Antwort, Timeout – degradiert stillschweigend zu den Phase-1-Varianten; ein Suchaufruf schlägt nie fehl, nur weil die Paraphrasen-Generierung fehlschlug.

**Merging:** Kandidaten aus jeder durchsuchten Variante werden anhand der Speicher-ID zusammengeführt, wobei der **höchste** Score pro ID erhalten bleibt (nicht summiert oder gemittelt – eine von zwei Varianten getroffene Erinnerung wird nicht gegenüber einer nur von ihrer besten Variante getroffenen Erinnerung überhöht), bevor auf das `limit` des Aufrufers gekürzt wird und Scoring/Ranking fortgesetzt werden. Das bedeutet, `semantic_score` eines Ergebnisses bedeutet jetzt "bester Score über alle durchsuchten Varianten hinweg" statt "Score gegen die wörtliche Anfrage" – eine Änderung dessen, was das Feld repräsentiert, auch wenn sein Wertebereich und seine Kalibrierung gegenüber `min_score`/Composite Ranking unverändert bleiben.

**Nicht auf Volltext angewendet:** Der eigenständige `mode: "fulltext"` und der Volltext-Zweig von Hybrid durchsuchen immer nur die einzelne Originalanfrage – der FTS5/BM25-Index (siehe [Volltextsuche](#volltextsuche)) wendet Stemming auf jeden Term an, was die meiste Flexionslücke schließt, für die die Query-Erweiterung existiert, entfernt aber keine Stoppwörter, sodass eine reine Stoppwort-Anfrage über den Volltext-Zweig weiterhin nichts liefert.

**Konfiguration** (`search.query_expansion` in `config.json`, siehe [Konfiguration](#konfiguration)):

| Feld | Standard | Bedeutung |
|---|---|---|
| `enabled` | `true` | Abschalter für das gesamte Feature. `false` stellt exakt das Kostenprofil vor der Query-Expansion wieder her (ein Embedding pro Anfrage). |
| `max_variants` | `2` | Obergrenze der insgesamt durchsuchten Varianten (Original + Stoppwort-bereinigt + LLM), unabhängig von `llm_paraphrase.variant_count`. Varianten über der Grenze werden verworfen, nicht aufgeschoben. |
| `keyword_stripped` | `true` | Aktiviert Phase 1 (die deterministische, modellfreie Variante). |
| `llm_paraphrase.enabled` | `false` | Aktiviert Phase 2. Erfordert einen auflösbaren API-Schlüssel, sonst wird die LLM-Expansion stillschweigend übersprungen (einmal beim Start protokolliert, nicht pro Aufruf). |
| `llm_paraphrase.mode` | `"paraphrase"` | `"paraphrase"` formuliert die Anfrage um; `"hyde"` generiert eine hypothetische Antwort-Passage zum Embedden. |
| `llm_paraphrase.variant_count` | `2` | Wie viele Paraphrase-/HyDE-Varianten pro Aufruf angefordert werden (1–3). |
| `llm_paraphrase.timeout_ms` | `3000` | Timeout für die Chat-Completion-Anfrage; ein Timeout zählt als Fehlschlag und degradiert zu Phase 1. |

---

### Recall vs. Search – Unterschiede

BHGBrain bietet zwei Tools für den Speicherabruf mit unterschiedlicher Semantik:

| Aspekt | `recall` | `search` |
|---|---|---|
| **Hauptzweck** | Die für den aktuellen Kontext relevantesten Erinnerungen abrufen | Den Speicher erkunden und untersuchen |
| **Suchmodus** | Immer semantisch (Vektorähnlichkeit) | Konfigurierbar: `semantic`, `fulltext` oder `hybrid` (Standard) |
| **Ergebnislimit** | 1–20 (Standard 5) | 1–50 (Standard 10) |
| **Score-Filterung** | `min_score`-Filter angewendet (Standard 0.6) | Kein Score-Filter |
| **Typ-Filterung** | Optionaler `type`-Filter (`episodic`/`semantic`/`procedural`) | Kein Typ-Filter |
| **Tag-Filterung** | Optionaler `tags`-Filter (beliebiger übereinstimmender Tag) | Kein Tag-Filter |
| **Namensraum** | Erforderlich (Standard `global`) | Erforderlich (Standard `global`) |
| **Sammlung** | Optional – weglassen, um alle Sammlungen zu durchsuchen | Optional |
| **Zugriffsverfolgung** | Ja – jeder Recall aktualisiert access_count und gleitendes Fenster | Ja – gleiches Verhalten |
| **Beabsichtigter Aufrufer** | KI-Agenten während der Aufgabenausführung | Menschen oder Admin-Agenten bei Untersuchungen |

**Score-Filterung bei Recall:**
Der Parameter `min_score` (Standard 0.6) fungiert als Qualitätssicherung – er wird auf das Feld `semantic_score` (Kosinus-Ähnlichkeit) angewendet, nicht auf den Composite-Rank-`score`, da `recall` im semantischen Modus läuft – nur Erinnerungen mit einer Kosinus-Ähnlichkeit ≥ 0.6 werden zurückgegeben. Dies verhindert irrelevante Ergebnisse. Sie können `min_score` senken, um mehr Ergebnisse auf Kosten der Präzision abzurufen.

```json
// Recall-Beispiel – semantisch, gefiltert nach Typ und Tags
{
  "query": "authentication architecture decisions",
  "namespace": "global",
  "type": "semantic",
  "tags": ["auth", "architecture"],
  "limit": 5,
  "min_score": 0.6
}
```

---

### Filterung

Sowohl `recall` als auch `search` unterstützen Namensraum- und Sammlungs-Scoping sowie Zeitraum-Filterung (`after`/`before`). `recall` unterstützt zusätzlich Typ- und Tag-Filterung.

**Namensraum-Filterung:** Wird immer angewendet. Alle Suchen sind auf einen einzelnen Namensraum beschränkt. Es gibt keine namensraumübergreifende Suche.

**Sammlungs-Filterung:** Optional. Wenn weggelassen:
- Bei der semantischen Suche wird die Qdrant-Sammlung `bhgbrain_{namespace}_general` durchsucht (die Standard-Sammlung für den Namensraum).
- Bei der Volltextsuche werden alle Erinnerungen im Namensraum unabhängig von der Sammlung durchsucht.

**Typ-Filterung (nur `recall`):** Übergeben Sie `"type": "episodic"` | `"semantic"` | `"procedural"`, um Ergebnisse auf einen einzelnen Speichertyp zu beschränken. Der Filter wird in den Speicher hinuntergereicht (ein Qdrant-Payload-Filter auf dem semantischen Pfad, ein SQL-Prädikat auf dem Volltext-Pfad), sodass `limit` passende Erinnerungen zählt, statt für nicht passende Kandidaten verbraucht zu werden, bevor die Filterung greift. Eine defensive Nachprüfung nach dem Abruf läuft weiterhin und sollte im Normalfall wirkungslos bleiben; entfernt sie doch einmal ein vom Speicher zurückgegebenes Ergebnis, erhöht sich ein `recall_zero_after_filter`-Zähler, damit Filter-Aushungerung beobachtbar bleibt.

**Tag-Filterung (nur `recall`):** Übergeben Sie `"tags": ["auth", "security"]`, um Ergebnisse auf Erinnerungen zu beschränken, die mindestens einen der angegebenen Tags haben (beliebige Übereinstimmung). Wie bei der Typ-Filterung wird dies in den Speicher hinuntergereicht, statt erst nach dem Abruf angewendet zu werden.

**Zeitraum-Filterung (`recall` und `search`):** Übergeben Sie `after` und/oder `before` (ISO-8601-Zeitstempel), um Ergebnisse auf Erinnerungen zu beschränken, deren `created_at` im angeforderten Zeitraum liegt – beide Grenzen sind einschließlich, und jede kann für ein offenes Ende weggelassen werden. Die Grenzen vergleichen mit `created_at` (wann die Erinnerung erstmals aufgezeichnet wurde), nicht mit `updated_at` (das das separate Recency-Decay-Signal im Composite Ranking steuert). Wie bei Typ/Tags wird der Filter in den Speicher hinuntergereicht, sodass `limit` Treffer innerhalb des Zeitraums zählt. Ein fehlerhafter Zeitstempel oder ein `after` nach `before` wird abgelehnt, bevor ein Speicher abgefragt wird.

---

### Score-Schwellenwerte und Composite Ranking

**`min_score` (nur recall):** Ein Mindestkosinus-Ähnlichkeitsscore zwischen 0 und 1, angewendet speziell auf das Feld `semantic_score` – nicht auf den Composite-Rank-`score` – da `recall` fest im semantischen Modus arbeitet und der Standardwert von `min_score` auf einen Kosinus-Ähnlichkeitsbereich kalibriert ist, nicht auf hybride RRF-Scores oder den Composite-Prior. Erinnerungen unter diesem Schwellenwert werden aus `recall`-Ergebnissen ausgeschlossen. Standard: 0.6.

**Ausschluss abgelaufener Erinnerungen:** Qdrants Vektorsuchfilter schließt Erinnerungen aus, bei denen `decay_eligible = true UND expires_at < now()`. T0/T1-Erinnerungen (decay_eligible = false) werden nie durch den vektorseitigen Filter ausgeschlossen. Auf der SQLite-Seite überprüft der Lifecycle-Service den Ablauf jeder aus dem Vektorspeicher zurückgegebenen Erinnerung erneut.

**Composite Ranking (alle Modi):** `score` ist die Relevanz multipliziert mit einem Prior aus Wichtigkeit, Zugriff und Aktualität – siehe [Composite Ranking](#composite-ranking) oben. T0-Erinnerungen (grundlegend) verfallen standardmäßig nie, sodass architektonisch bedeutsame Inhalte auch mit zunehmendem Alter dauerhaft gut platziert bleiben.

---

## Sicherung & Wiederherstellung

```mermaid
sequenceDiagram
    participant C as Caller
    participant S as BHGBrain Server
    participant DB as SQLite
    participant FS as Filesystem

    rect rgb(230, 245, 230)
        Note over C,FS: CREATE BACKUP
        C->>S: backup create
        S->>DB: VACUUM INTO a scratch export file
        S->>FS: Stream-hash the export (bounded memory)
        S->>S: Build JSON header<br/>(version, count, checksum, header_checksum)
        S->>FS: Stream header + export into a unique temp file,<br/>fsync, rename into place (backups/)
        FS-->>S: Success
        S->>S: Prune backups over count/age bounds
        S-->>C: path, size, memory_count
    end

    rect rgb(230, 235, 250)
        Note over C,FS: RESTORE BACKUP
        C->>S: backup restore (path)
        S->>S: Acquire cross-process restore lock
        S->>FS: Read .bhgb file; verify header_checksum + body checksum
        alt Checksum or version invalid
            S-->>C: ❌ INVALID_INPUT (live database untouched)
        else Checksum valid
            S->>FS: Write candidate to a scratch file;<br/>open it, run integrity_check + schema/count checks
            alt Candidate fails validation
                S-->>C: ❌ live database untouched
            else Candidate valid
                S->>DB: Checkpoint + close live connection
                S->>FS: Rename live db aside (pre-restore-*),<br/>rename candidate into place
                S->>DB: Reopen; re-verify record count
                alt Activation or post-activation check fails
                    S->>FS: Rename pre-restore image back; reopen
                    S-->>C: ❌ prior database restored and active
                else Activation succeeds
                    S->>S: Reconcile vectors: stream drift + surplus scan,<br/>prune vector-only orphans
                    S-->>C: memory_count, metadata_activated: true, vector_reconciliation
                end
            end
        end
    end
```

### Sicherung erstellen

```json
{ "action": "create" }
```

Oder über CLI:
```bash
bhgbrain backup create
```

Sicherungen erfassen die gesamte SQLite-Datenbank (alle Erinnerungen, Kategorien, Sammlungen, Audit-Protokoll, Revisionen und Archivdatensätze) als einzelne `.bhgb`-Datei im Unterverzeichnis `backups/` Ihres Datenverzeichnisses. Die Erstellung streamt den Datenbankexport durch Hashing und Festplattenausgabe — der Spitzenspeicherverbrauch bleibt unabhängig von der Datenbankgröße auf eine kleine, feste Anzahl von Chunks begrenzt, statt den gesamten Export auf einmal im Speicher zu halten.

**Sicherungsdateiformat:**
```
[4 Bytes: Header-Länge (UInt32LE)]
[Header-Bytes: JSON-Header]
[verbleibende Bytes: SQLite-Datenbankexport]
```

Der JSON-Header (Formatversion 2) enthält:
```json
{
  "version": 2,
  "memory_count": 1234,
  "checksum": "<sha256 of db data>",
  "created_at": "2026-03-15T12:00:00Z",
  "embedding_model": "text-embedding-3-small",
  "embedding_dimensions": 1536,
  "header_checksum": "<sha256 of the canonical fields above>"
}
```

`header_checksum` authentifiziert die Header-Felder selbst (sodass ein manipulierter `memory_count`/`checksum`/Embedding-Felder abgelehnt wird, bevor die Wiederherstellung ihnen für irgendetwas Destruktives vertraut) und wird zusätzlich zur Body-Prüfsumme verifiziert. Version-1-Sicherungen (ohne `header_checksum`) bleiben über einen Kompatibilitäts-Parser lesbar, der ihren nicht authentifizierten Feldern nie destruktiv vertraut; jede andere Version wird mit `INVALID_INPUT` abgelehnt, bevor die Wiederherstellung die aktive Datenbank berührt.

**Was NICHT in der Sicherung enthalten ist:**
- Qdrant-Vektordaten sind **nicht** enthalten. Nach der Wiederherstellung aus einer Sicherung werden Vektoren gegen Abweichungen abgeglichen (siehe unten), statt im Archiv gebündelt zu sein — das hält Sicherungen klein und portabel.

**Sicherungsintegrität:** Sowohl die SHA-256-Prüfsumme des Bodys als auch die eigene `header_checksum` des Headers werden verifiziert, bevor irgendein Header-Feld destruktiv verwendet wird. Eine beschädigte oder abgeschnittene Datei, oder eine, deren Header unabhängig vom Body manipuliert wurde, lässt die Wiederherstellung mit `INVALID_INPUT` fehlschlagen, bevor die aktive Datenbank berührt wird.

**Dauerhaftes Committen:** Sicherungsdateien (und das wiederhergestellte Datenbank-Image) werden in eine eindeutige temporäre Datei mit restriktiven `0600`-Berechtigungen geschrieben, per `fsync` gesichert, an ihren endgültigen Platz umbenannt, und das enthaltende Verzeichnis wird ebenfalls per `fsync` gesichert, sofern das Dateisystem dies unterstützt — ein Prozess- oder Host-Absturz, nachdem die Sicherungserstellung Erfolg gemeldet hat, hinterlässt niemals eine unvollständige Datei am endgültigen Pfad, und ein unterbrochener Schreibvorgang überschreibt nie die temporäre Datei eines anderen Schreibers, die noch in Arbeit ist.

**Sicherungsmetadaten** werden in der SQLite-Tabelle `backup_metadata` verfolgt, damit `backup list` Informationen über historische Sicherungen zurückgeben kann.

**Aufbewahrung von Sicherungsdateien:** Nach jeder erfolgreichen `backup create` werden Sicherungen, die die konfigurierte Anzahl oder das Alter überschreiten, entfernt (Datei und Metadaten-Zeile zusammen). Konfiguration über `backup.retention` in `config.json`:

```json
{
  "backup": {
    "retention": {
      "max_count": 30,
      "max_age_days": 90
    }
  }
}
```

Jede Grenze allein genügt, um eine Sicherung zu entfernen; setzen Sie eine Grenze auf `null`, um sie zu deaktivieren (beide `null` deaktiviert die Aufbewahrung vollständig — nicht empfohlen, da der Sicherungsspeicher sonst unbegrenzt und proportional zur Datenbankgröße wächst). Eine Sicherung, deren Datei-Löschung fehlschlägt, bleibt in den Metadaten, damit der nächste Durchlauf sie erneut versucht, statt den Überblick über sie zu verlieren. Eine Sicherung außerhalb der Grenzen, deren Datei bereits verschwunden ist, wird in ihrer veralteten Metadaten-Zeile bereinigt und getrennt von einer echten Löschung markiert. `backup list` markiert außerdem (`missing: true`) jede Sicherung, deren Datei verschwunden ist, deren Metadaten-Zeile aber noch nicht bereinigt wurde, statt sie als wiederherstellbare Sicherung darzustellen.

### Sicherungen auflisten

```json
{ "action": "list" }
```

Gibt zurück:
```json
{
  "backups": [
    {
      "path": "/home/user/.bhgbrain/backups/2026-03-15T12-00-00-000Z.bhgb",
      "size_bytes": 2048576,
      "memory_count": 1234,
      "created_at": "2026-03-15T12:00:00Z",
      "missing": false
    }
  ]
}
```

### Aus Sicherung wiederherstellen

Die Wiederherstellung ist eine Operator-Aktion. Mit dem Standardwert
`security.expose_admin_tools: false` führen Sie sie über die Befehlszeile aus:

```bash
bhgbrain backup restore /home/user/.bhgbrain/backups/2026-03-15T12-00-00-000Z.bhgb
```

Wenn `security.expose_admin_tools: true` gesetzt ist, können MCP- und REST-Aufrufer
außerdem `backup` mit folgendem Aufruf verwenden:

```json
{
  "action": "restore",
  "path": "/home/user/.bhgbrain/backups/2026-03-15T12-00-00-000Z.bhgb"
}
```

**Pfadbeschränkung:** Über MCP und REST (wenn `security.expose_admin_tools: true`
gesetzt ist) akzeptiert `path` nur eine reguläre Datei innerhalb des
Sicherungsverzeichnisses des Servers (`<data_dir>/backups`) — entweder einen bloßen
Dateinamen aus `backup list` oder den vollständigen Pfad, den `backup create`
zurückgegeben hat. Pfade, die außerhalb dieses Verzeichnisses liegen (einschließlich
über `..` oder einen symbolischen Link), oder solche, die keine regulären Dateien sind,
werden mit `INVALID_INPUT` (`"Backup path must be inside the backups directory"`)
abgelehnt, ohne die Datei zu öffnen; diese Ablehnung ist unabhängig davon identisch,
ob der externe Pfad existiert oder nicht. Eine fehlende Datei innerhalb des
Sicherungsverzeichnisses meldet `Backup file not found`. Die CLI
(`bhgbrain backup restore <path>`) ist davon ausgenommen: Sie kann aus jedem lesbaren
Pfad wiederherstellen, sodass ein Operator eine von anderweitig kopierte Sicherung
wiederherstellen kann.

**Wiederherstellungsprozess:**
1. Die prozessübergreifende Wiederherstellungssperre erwerben (siehe unten) und prüfen, ob die Datei vorhanden ist, ihre Formatversion unterstützt wird und sowohl Header- als auch Body-Prüfsumme übereinstimmen.
2. Die Kandidaten-Datenbank in eine Scratch-Datei schreiben und sie *vor* jeder Berührung der Live-Datenbank validieren: öffnen, `PRAGMA integrity_check` ausführen, bestätigen, dass das Schema lesbar ist, und bestätigen, dass ihre Datensatzanzahl mit `memory_count` aus dem Header übereinstimmt. Ein Kandidat, der eine dieser Prüfungen nicht besteht, lässt die Live-Datenbank vollständig unberührt.
3. Die Live-Verbindung checkpointen und schließen, die Live-Datenbankdatei *beiseite* an einen eindeutigen Pre-Restore-Pfad umbenennen (nicht direkt überschrieben), den validierten Kandidaten an ihre Stelle umbenennen und neu öffnen.
4. Die Datensatzanzahl der neu geöffneten Datenbank erneut verifizieren. Wenn die Aktivierung oder diese Prüfung nach der Aktivierung fehlschlägt, wird das Pre-Restore-Image zurück an seinen Platz umbenannt und neu geöffnet — die Wiederherstellung hinterlässt immer eine funktionierende, live geöffnete Datenbank, nie eine halb ausgetauschte oder beschädigte.
5. Vektoren gegen tatsächliche Abweichungen (Drift) und vektor-only Überschuss (siehe unten) abgleichen und `{ memory_count: <Anzahl>, metadata_activated: true, vector_reconciliation: {...} }` zurückgeben.

**Wiederherstellung ist live:** Die wiederhergestellte Datenbank ist sofort aktiv. Ein Neustart des Servers ist nicht erforderlich. Die Antwort enthält `metadata_activated: true` zur Bestätigung.

**Rollback-Garantie:** Ein gemeldeter Wiederherstellungsfehler — ob aus der Vor-Aktivierungs-Validierung, dem Live/Kandidat-Dateiaustausch oder der Datensatzanzahl-Prüfung nach der Aktivierung — hinterlässt immer die vorherige Datenbank wiederherstellbar und neu geöffnet, nie eine Datenbank, die fehlt, halb geschrieben oder stillschweigend falsch ist. Die Fehlermeldung sagt explizit, ob die vorherige Datenbank wiederhergestellt wurde (`"...the prior database was restored and is active"`) oder nie berührt wurde (`"...before any change to the active database"`).

**Prozessübergreifender Ausschluss:** Eine exklusive Sperrdatei (`<data_dir>/.restore.lock`) wird für die gesamte Wiederherstellung gehalten, und jede SQLite-Mutation (in diesem oder einem anderen Prozess) prüft auf sie — eine überlappende Wiederherstellung von einem anderen CLI-Aufruf oder Serverprozess, oder ein gewöhnlicher Schreibvorgang, der mit einer aktiven Wiederherstellung konkurriert, schlägt sichtbar mit einem wiederholbaren `CONFLICT` fehl (`"Backup restore is already active for this data directory"` oder `"Storage lifecycle operation in progress: restore (held by another process)"`), statt auf ein Datenbank-Image zu schreiben, das gerade umbenannt oder ersetzt wird.

**Die Vektor-Abgleichung ist drift-basiert, begrenzt und bidirektional.** Die Wiederherstellung leert und re-embedded nicht bedingungslos den gesamten Bestand: Sie durchläuft jede verwaltete Qdrant-Sammlung einmal als Stream (ohne je eine ganze Sammlung im Speicher zu puffern) und vergleicht die Prüfsumme jedes Punkts mit der wiederhergestellten SQLite-Zeile, wobei nur neue oder inhaltlich geänderte Erinnerungen für ein erneutes Embedding markiert werden. Sie identifiziert außerdem **vektor-only Überschuss** — Qdrant-Punkte ohne entsprechende Zeile im wiederhergestellten SQLite-Image überhaupt, die zurückbleiben, wenn die Sicherung ihnen vorausgeht — und löscht sie in begrenzten Batches, beschränkt auf die eigenen Punkte dieses Geräts (oder Legacy-Punkte, die der Geräte-Kennzeichnung vorausgehen), sodass der legitime geräteübergreifende Such-Fallback eines anderen Geräts nie berührt wird. Ein Überschuss-Punkt, dessen Löschung fehlschlägt, bleibt als wiederholbare Waisen-Arbeit zurück und hält `vector_reconciliation` degradiert, statt fälschlich als gesund gemeldet zu werden, sodass er nie als nicht-verfallender Payload-Fallback im Recall auftauchen kann. Wenn sich das Embedding-Modell/die Dimensionen seit der Erstellung des Backups geändert haben, greift stattdessen ein vollständiger Neuaufbau; wenn der Qdrant-Zustand einfach nicht *gelesen* werden kann (ein vorübergehender Ausfall, keine Modelländerung), wird der Bestand konservativ neu eingebettet, ohne etwas zu löschen, und als eigene Ursache `inspection-failed` gemeldet, statt fälschlich als Modelländerung eingestuft zu werden. Wenn das wiederhergestellte Image Erinnerungen trotz übereinstimmender Prüfsummen weiterhin als `vector_synced = 0` führt (veraltete Flags, die das Backup mitbrachte), verifiziert die Wiederherstellung diese Zeilen gegen Qdrant, bevor sie das meldet — bestätigte Vektoren bekommen ihr Flag ohne erneutes Embedding gesetzt, und nur ein echter Rest geht an die begrenzte Hintergrundaufgabe. Das `unsynced_vectors` der Wiederherstellungsantwort spiegelt immer die Zeilen wider, die SQLite tatsächlich als unsynchronisiert führt, niemals weniger. Sobald diese Prüfung abgeschlossen ist, wird die Wiederherstellungssperre freigegeben — `vector_reconciliation.state` ist sofort `"reconciled"`, wenn nichts abgewichen ist, kein Überschuss verbleibt und die Verifizierung keine veralteten Flags übrig ließ, oder `"reconciling"`, wenn das erneute Embedding der abweichenden/fehlenden Teilmenge in einer begrenzten Hintergrundaufgabe (Timeout und Batch-Obergrenze pro Durchlauf, mit automatischen Wiederholungsversuchen) fortgesetzt wird oder unbereinigter Überschuss als wiederholbare Arbeit verbleibt, nachdem der Aufruf bereits zurückgekehrt ist. Fragen Sie `health://status` (`components.vector_reconciliation`) ab, um den Fortschritt zu beobachten.

---

## Gesundheitszustand & Metriken

### Health-Endpunkte

Der HTTP-Health-Check ist dreigeteilt, damit eine günstige, hochfrequente
Liveness-Prüfung, eine begrenzte Readiness-Prüfung und der vollständige
authentifizierte Diagnose-Snapshot jeweils den passenden Kosten- und
Zugriffskontroll-Zuschnitt haben (bound-qdrant-http-runtime):

```bash
GET /health/live   # unauthentifiziert, keine Abhängigkeits-I/O — Neustart-/Liveness-Entscheidungen
GET /health/ready   # unauthentifiziert, gecachte Abhängigkeitsprüfung — 503 wenn nicht bereit
GET /health          # authentifiziert, vollständiger Diagnose-Snapshot
# oder über CLI (vollständiger Diagnose-Snapshot, wie GET /health):
bhgbrain health
```

- **`GET /health/live`** — `{ "status": "ok", "uptime_seconds": 86400 }`. Synchron, ohne
  jede Abhängigkeit (nicht einmal SQLite), bleibt also bei jeder Abfragerate günstig.
  Immer `200`. Für Neustart-/Liveness-Entscheidungen des Orchestrators (genau das fragt
  auch der `HEALTHCHECK` des Docker-Images ab — siehe [Docker](#docker)).
- **`GET /health/ready`** — prüft nur die beiden Abhängigkeiten, ohne die eine Anfrage
  nicht funktionieren kann: SQLite (ein lokales `SELECT 1`) und Qdrant (eine begrenzte,
  gecachte Vektorabfrage-Probe — siehe unten). Liefert `{ "ready": true|false,
  "components": { "sqlite": {...}, "qdrant": {...} } }`, `200` wenn bereit und `503`
  wenn eine der beiden Abhängigkeiten fehlerhaft ist. Anders als `/health/live` ist
  dieser Endpunkt *nach* dem Rate Limiting registriert, und die Qdrant-Probe selbst ist
  gecacht, sodass eine Flut unauthentifizierter Readiness-Abfragen nicht zu einer Flut
  frischer Qdrant-Anfragen wird.
- **`GET /health`** — der vollständige Diagnose-Snapshot (Embedding, Retention,
  Scheduler, Circuit Breaker, Zähler pro Stufe usw.), der nun dieselbe
  Bearer-Authentifizierung wie jede andere Route erfordert. Teilt sich dieselbe
  gecachte Qdrant-Probe mit `/health/ready`.

Gibt einen `HealthSnapshot` von `GET /health` zurück:

```json
{
  "status": "healthy",
  "components": {
    "sqlite": { "status": "healthy" },
    "qdrant": { "status": "healthy" },
    "embedding": { "status": "healthy" },
    "vector_reconciliation": {
      "status": "healthy",
      "state": "reconciled",
      "unsynced_vectors": 0,
      "drift_cause": null,
      "qdrant_points_total": 1234,
      "sqlite_memory_count": 1234,
      "checked_at": "2026-03-01T00:00:00.000Z"
    },
    "retention": { "status": "healthy" },
    "capacity": {
      "status": "healthy",
      "db_size_bytes": 8388608,
      "db_size_limit_bytes": 2147483648,
      "db_size_percent": 0.4,
      "memory_count": 1234,
      "memory_count_limit": 500000,
      "memory_count_percent": 0.2
    },
    "schedulers": { "status": "healthy" },
    "bootstrap_hydration": { "status": "healthy" }
  },
  "memory_count": 1234,
  "db_size_bytes": 8388608,
  "uptime_seconds": 86400,
  "retention": {
    "counts_by_tier": {
      "T0": 42,
      "T1": 310,
      "T2": 882,
      "T3": 0
    },
    "expiring_soon": 5,
    "archived_count": 128,
    "unsynced_vectors": 0,
    "over_capacity": false,
    "cleanup_lag_seconds": 120
  },
  "circuitBreakers": {
    "openai_embedding": "closed",
    "qdrant": "closed"
  }
}
```

`components.retention` wird ebenfalls `"degraded"` (mit Nachricht), wenn der letzte GC-Lauf — geplant oder manuell — einen teilweisen Fehler gemeldet hat (ein Archivierungs- oder Löschschritt ist fehlgeschlagen), unabhängig vom Kapazitätsdruck der Stufen. Der Status wird beim nächsten sauberen GC-Lauf wieder auf `"healthy"` zurückgesetzt.

`components.capacity` prüft `retention.max_db_size_gb`/`retention.max_memories` (die harten Obergrenzen) UND `retention.warn_at_percent` (eine frühe Warnschwelle, Standard 80 %) gegen die aktuelle Byte-Größe und Speicheranzahl des Stores — der Status wird `"degraded"`, sobald eine der beiden die Warnschwelle überschreitet, mit einer Nachricht, die zwischen „nähert sich" der Grenze und tatsächlich „erreicht" unterscheidet, sodass ein Betreiber Vorwarnzeit hat, bevor Schreibvorgänge betroffen sind. `db_size_percent`/`memory_count_percent` werden immer gemeldet, unabhängig vom Status.

`components.vector_reconciliation.state` ist entweder `"reconciled"` (gesund — SQLite und der Vektor-Store stimmen überein), `"reconciling"` (eine Wiederherstellung oder ein begrenztes Hintergrund-Re-Embedding läuft gerade), `"pending"` (SQLite-Metadaten benötigen Vektoren, und nichts gleicht das gerade ab — automatische Wiederholung ausgeschöpft, oder ein Reparaturlauf ist nötig) oder `"surplus_suspected"` (der Vektor-Store meldet deutlich mehr verwaltete Punkte, als SQLite maßgebliche Erinnerungen dafür hat — vermutlich verwaiste, nur-vektor-vorhandene Punkte aus einem unterbrochenen Löschvorgang). `drift_cause` unterscheidet, sofern nicht `null`, *warum* `"reconciling"`/`"pending"` degradiert ist: `"full-rebuild"` (das Embedding-Modell/die Dimensionen haben sich seit der letzten Wiederherstellung geändert), `"inspection-failed"` (ein vorübergehender Qdrant-Lesefehler während der letzten Wiederherstellung, vorsorglich als re-embedding-bedürftig behandelt — **keine** Modelländerung) oder `"partial-drift"` (eine gewöhnliche Prüfsummen-Abweichung im Inhalt). Der Wert bleibt über den Wiederherstellungsaufruf hinaus, der ihn entdeckt hat, gespeichert und ist daher bei späteren `/health`-Abfragen sichtbar, bis die Abgleichung ihn auflöst. `qdrant_points_total`/`sqlite_memory_count`/`checked_at` melden den gecachten bidirektionalen Zählvergleich (Task 3.2), der `"surplus_suspected"` erkennt — 60 Sekunden gecacht (ein Scan über alle Qdrant-Collections, kein günstiger lokaler Lesevorgang), kann also bis zu diese Zeitspanne hinter einem live geschriebenen Wert zurückliegen; schlägt die Berechnung vorübergehend fehl, werden die Felder für diese Abfrage einfach weggelassen, statt die gesamte Antwort scheitern zu lassen.

`components.sqlite` bleibt `"healthy"`, führt aber eine `message`, wenn das laufende SQLite-Build kein `fts5`-Modul besitzt: Die Volltextsuche läuft dann über den alten `LIKE`-basierten Matcher (siehe [Volltextsuche](#volltextsuche)) statt über einen FTS5/BM25-Index. Dies wird auch einmalig beim Start protokolliert (`event: "fts5_unavailable"`).

`components.bootstrap_hydration` wird `"degraded"` (mit Nennung der betroffenen Collection(s) in `message`), solange eine Qdrant-Collection im dauerhaften Hydration-Status dieses Geräts als `"failed"` verzeichnet ist — d. h. ein Vektor-zu-SQLite-Hydration-Durchlauf ist für diese Collection auf einen Fehler gestoßen (ein vorübergehender Netzwerk-/Qdrant-Fehler, kein Datenproblem einzelner Punkte) und wurde noch nicht erfolgreich wiederholt. Der Status wechselt zurück auf `"healthy"`, sobald ein späterer Hydration-Durchlauf (der nächste Prozessstart oder `bhgbrain repair --from-qdrant`) diese Collection erfolgreich hydriert. Siehe [Reparatur und Wiederherstellung](#reparatur-und-wiederherstellung).

**Gesamtstatus-Logik:**
- `unhealthy` — wenn SQLite oder Qdrant fehlerhaft ist
- `degraded` — wenn Einbettung degradiert/fehlerhaft ist, ODER Aufbewahrung degradiert ist (über Kapazität oder nicht synchronisierte Vektoren), ODER die Kapazität die Warnschwelle überschreitet, ODER die Vektorabgleichung sich in `reconciling`/`pending`/`surplus_suspected` befindet, ODER ein Scheduler fehlgeschlagen oder nicht aktiviert ist, ODER eine Bootstrap-Hydration-Collection degradiert ist (fehlgeschlagen und auf Wiederholung wartend)
- `healthy` — alle Komponenten sind gesund

**Komponentenstatus:**

| Komponente | Gesunder Zustand | Degradierter Zustand | Fehlerhafter Zustand |
|---|---|---|---|
| `sqlite` | `SELECT 1` erfolgreich | — | Abfrage wirft Fehler |
| `qdrant` | Eine begrenzte, lesende Vektorabfrage ist erfolgreich (ein leeres Ergebnis oder eine noch nicht angelegte Collection gelten ebenfalls als gesund) | — | Die Vektorabfrage selbst schlägt fehl, auch wenn der Server erreichbar ist |
| `embedding` | Embed-API-Aufruf erfolgreich | Fehlende Anmeldedaten oder nicht erreichbar | — |
| `retention` | Alle Budgets innerhalb der Limits, keine nicht synchronisierten Vektoren | Budget überschritten ODER nicht synchronisierte Vektoren > 0 | — |
| `capacity` | DB-Größe und Speicheranzahl beide unter `warn_at_percent` ihrer konfigurierten Limits | Eine der beiden überschreitet `warn_at_percent`, oder erreicht ihre harte Obergrenze | — |
| `vector_reconciliation` | SQLite und Qdrant stimmen überein (keine nicht synchronisierten Metadaten, kein vermuteter Überschuss) | Abgleichung läuft, steht aus, oder ein vermuteter Vektor-Überschuss | — |
| `schedulers` | Jeder konfigurierte geplante Job (Cleanup, Distillation) und die Aktualisierung der Vektor-Payloads ist aktiviert und ohne verzeichneten Fehler | Ein konfigurierter Job ist bei seinem letzten Lauf fehlgeschlagen oder ist nicht aktiviert | — |
| `bootstrap_hydration` | Jede entdeckte Qdrant-Collection ist hydriert (oder es existiert noch keine) | Mindestens eine Collection konnte nicht hydriert werden und wartet auf Wiederholung | — |

**Circuit-Breaker:** Das `circuitBreakers`-Objekt meldet den Zustand jedes Unterbrechers für externe Abhängigkeiten (`closed`, `open` oder `half-open`). Ist ein Breaker `open`, werden Anfragen an diese Abhängigkeit bis zum Ablauf des Öffnungsfensters und einer erfolgreichen Half-Open-Probe mit einem `CircuitOpenError` kurzgeschlossen. Schwellenwerte werden über `resilience.circuit_breaker` konfiguriert (siehe [Konfiguration](#konfiguration)).

**HTTP-Statuscodes (`GET /health`):**
- `200` für sowohl `healthy` als auch `degraded`
- `503` für `unhealthy`

(`GET /health/ready` verwendet seine eigene `ready`/`503`-Zuordnung — siehe oben —
unabhängig vom `healthy`/`degraded`/`unhealthy`-Statusfeld von `GET /health`.)

Einbettungsgesundheit wird 30 Sekunden lang zwischengespeichert, um API-Aufrufe zu
OpenAI pro Probe zu vermeiden. Die Qdrant-Health-Probe (gemeinsam genutzt von
`/health` und `/health/ready`) wird aus demselben Grund 5 Sekunden lang
zwischengespeichert und verwendet ein eigenes, kurzes clientseitiges Timeout
(`qdrant.health_timeout_ms`, Standard 3000) statt des längeren
`qdrant.operation_timeout_ms` der Anfragepfad-Qdrant-Aufrufe — ein stockendes Qdrant
degradiert den Health-Status schnell, ohne dass Aufrufer die volle operative Frist
abwarten müssen. Siehe [Vollständige Konfigurationsreferenz](#vollständige-konfigurationsreferenz).

### Abhängigkeits-Timeouts, begrenzte Fan-Out und Circuit-Breaker-Abdeckung

Jede Qdrant-Operation des Servers — Schreiben, Lesen, Cleanup/Kompaktierung,
Snapshot-Erstellung, Collection-Scroll/-Liste/-Löschung — ist durch
`qdrant.operation_timeout_ms` begrenzt (Standard 10000, clientseitig via
`AbortController`) und läuft über den gemeinsamen Qdrant-Circuit-Breaker
(`resilience.circuit_breaker`), sodass ein blockierter Qdrant-Endpunkt auf jedem
Codepfad schnell fehlschlägt statt nur auf manchen. Die Health-Probe verwendet
bewusst einen eigenen Client und ein eigenes Timeout (`qdrant.health_timeout_ms`)
und berührt den Breaker nie (siehe oben).

Ein `recall`/`search`-Aufruf ohne konkrete `collection` fächert über jede Collection
im Namespace auf. Dieser Fan-Out wird über `qdrant.fanout` begrenzt:
`max_collections` (Standard 25) begrenzt, wie viele Collections ein Aufruf maximal
anspricht — darüber hinaus wird die Zielliste deterministisch gekürzt —, und
`concurrency` (Standard 5) begrenzt, wie viele davon gleichzeitig laufen (in
Batches fester Größe), und `per_target_limit` (Standard 50) begrenzt das
`limit` jedes einzelnen Ziels beim tatsächlichen Fan-Out (mehr als ein Ziel) —
eine explizite Ein-Collection-Suche nutzt immer das volle, unbegrenzte `limit`
des Aufrufers. Kürzungen werden über das Gauge `bhgbrain_qdrant_fanout_width`
und den Zähler `bhgbrain_qdrant_fanout_truncated_total` sichtbar gemacht (siehe
[Metriken](#metriken)) sowie über eine `qdrant_fanout_truncated`-Logzeile, nicht im
Antwortkörper von `search`/`recall` selbst.

### Outbound AI Request Policy

Jedes OpenAI-kompatible Feature — Embedding (OpenAI-Provider; Azure behält seinen
eigenen abgeleiteten ressourcenspezifischen Endpunkt), Multi-Kandidaten-Extraktion,
optionales Reranking, LLM-gestützte Zusammenfassung, die LLM-Paraphrase/HyDE-Phase der
Multi-Query-Expansion, Widerspruchserkennung und geplante Distillation — sendet seine
Chat-/Embedding-Anfragen über eine gemeinsame Anfragegrenze, statt dass jedes Feature
unabhängig einen eigenen `fetch`-Aufruf konstruiert. Diese Grenze bietet:

- **Eine gemeinsame Basis-URL** (`llm.base_url`, Standard `https://api.openai.com/v1`):
  Zeigen Sie sie auf ein validiertes OpenAI-kompatibles Gateway, um alle diese Features
  gleichzeitig darüber zu leiten. Feature-spezifische Modellnamen, Zugangsdaten und
  Pro-Feature-Timeouts (`pipeline.extraction_timeout_ms`, `search.rerank.timeout_ms` usw.)
  bleiben unberührt — nur Endpunkt und Retry-Regelwerk sind gemeinsam.
- **Optionale gemeinsame Entra-Authentifizierung** (`llm.auth`, Standard `"api-key"`):
  Bei `"entra"` authentifiziert sich jedes Chat-Feature gegen `llm.base_url`
  mit einem Microsoft-Entra-Token der Managed Identity (pro Versuch aufgelöst,
  vor Ablauf erneuert) statt mit seinem Feature-API-Schlüssel — siehe
  [Azure Entra ID (Managed Identity)](#azure-entra-id-managed-identity).
- **Eine Deadline, die die gesamte Antwort abdeckt**, nicht nur den anfänglichen
  Verbindungsaufbau: Der konfigurierte Timeout bleibt während des Header-Empfangs, des
  Body-Lesens, der JSON-Parsierung und der eigenen Antwortvalidierung des Features aktiv.
  Ein Anbieter, der erfolgreiche Header zurückgibt und dann mitten im Body stockt, bricht
  weiterhin bei der Deadline ab und — sofern das Feature durch einen Circuit Breaker
  abgesichert ist — zählt das als Breaker-Fehlschlag, nicht als stiller Erfolg.
- **Einheitliche HTTP-/Netzwerkfehlerklassifizierung**: `429` und `408` sind immer
  wiederholbar; `500`/`502`/`503`/`504` sind wiederholbar (andere 5xx-Codes sowie jeder
  andere 4xx-Code gelten als dauerhaft — ein erneuter Versuch kann falsche Zugangsdaten
  oder eine fehlerhafte Nutzlast nicht beheben); Netzwerkfehler und Timeouts sind
  wiederholbar. Ein `Retry-After`-Header bei einer `429`/`5xx`-Antwort hebt die Verzögerung
  des nächsten Versuchs auf mindestens diesen Wert an, begrenzt durch
  `llm.retry.max_backoff_ms`.
- **Begrenzte, mit Jitter versehene Wiederholungen** (`llm.retry.max_attempts`/
  `backoff_ms`/`max_backoff_ms`, Standard `3`/`200`/`2000`): Die gesamte Retry-Schleife
  für einen logischen Aufruf — einschließlich jedes internen Versuchs — zählt höchstens
  ein Circuit-Breaker-Ergebnis, sodass ein vorübergehender Fehlschlag, der beim zweiten
  Versuch gelingt, niemals einen Breaker auslöst, den ein gesunder Anbieter nicht auslösen
  würde. Embedding-Anfragen verwenden ihr eigenes, gleichwertiges `embedding.retry`-
  Regelwerk (einschließlich `max_backoff_ms`) statt `llm.retry`, da Embeddings bereits ein
  eigenes Batching-Anliegen (`max_batch_inputs`) haben.
- **Antwortvalidierung, bevor einer Anbieterausgabe vertraut wird**: Jede
  Embedding-Anfrage (OpenAI und Azure gleichermaßen, in Blöcke von
  `embedding.max_batch_inputs` aufgeteilt) prüft, dass das zurückgegebene Array genau
  einen Vektor pro angefragter Eingabe enthält und dass jeder Vektor mit den
  konfigurierten `embedding.dimensions` übereinstimmt, bevor die Ergebnisse in der
  Eingabereihenfolge wieder zusammengesetzt werden — ein zu kurzer oder fehlerhafter
  Batch lässt den gesamten Aufruf fehlschlagen, statt Vektoren stillschweigend den
  falschen Erinnerungen zuzuordnen.

Die semantische Suche bewahrt den ursprünglichen klassifizierten Fehler des
Embedding-Anbieters (dessen Code und ob er wiederholbar ist), statt ihn immer durch eine
generische Meldung zu ersetzen; der Fallback-Pfad der hybriden Suche auf reine
Volltextsuche protokolliert und misst dieselbe Klassifizierung zusammen mit dem
`fulltext_only`-Fallback, sodass ein Betreiber in beiden Modi eine vorübergehende
Ratenbegrenzung von einem dauerhaften Authentifizierungsfehler unterscheiden kann.

### MCP über HTTP ist zustandslos

Der HTTP-Transport bedient MCP ohne Protokollsitzungen (Breaking Change in dieser
Version). Jede `POST /mcp`-Anfrage — `initialize`, `tools/call`, beliebige — erhält
einen frischen In-Memory-MCP-Server und ein zustandsloses SDK-Transport und wird für
sich beantwortet. Der Server stellt keine `Mcp-Session-Id` aus, verlangt keine und
ignoriert jede, die ein Client sendet; ein Tool-Aufruf gelingt daher ohne vorheriges
`initialize`, nach beliebiger Inaktivität und über einen Server-Neustart hinweg. Wenn
eine Anfrage abgeschlossen ist — oder ihr Client die Verbindung mitten in der Anfrage
trennt — wird alles, was für sie erstellt wurde, geschlossen und freigegeben.

`GET /mcp` und `DELETE /mcp` antworten mit `405` und `Allow: POST` (ebenfalls eine
Breaking Change): Der zustandslose Transport hält keinen eigenständigen Event-Stream
offen, und es gibt keine Sitzung, die beendet werden könnte. Authentifizierung,
Ratenbegrenzung und das Anfragegrößenlimit laufen vor all dem unverändert, wie auf
jeder anderen Route.

Betrieblich sind Sitzungsregistry, Idle-Sweep, Kapazitätsobergrenze und
Stream-Zählung entfernt, zusammen mit ihren Metriken (`bhgbrain_mcp_sessions_active`,
`bhgbrain_mcp_sessions_evicted_total`) und Log-Ereignissen (`mcp_session_*`,
`mcp_stream_*`) — wer diese beobachtet hat, wechselt zu `tool_call`/`tool_error`
(pro Aufruf, mit `request_id`) und `/health/live`. Die früheren Einstellungen
`transport.http.mcp_session` existieren nicht mehr; eine `config.json`, die den Block
noch enthält, lädt (er wird ignoriert), und der Server protokolliert genau ein
`config_deprecated`-Ereignis beim Start, wenn ein Wert vom alten Standard abwich.

**MCP SDK v2 und Version `2026-07-28`:** Beide Transportwege laufen nun auf
`@modelcontextprotocol/server` und `@modelcontextprotocol/node` (ersetzt
`@modelcontextprotocol/sdk`). Über HTTP werden `2026-07-28`-Anfragen von
`createMcpHandler` ohne Handshake bedient: `server/discover` wirbt für
`2026-07-28`, die Fähigkeiten und die Anweisungen des Servers, und jede Anfrage
trägt ihre eigene Protokollversion und Client-Fähigkeiten. Das SDK prüft
`MCP-Protocol-Version`, `Mcp-Method` und `Mcp-Name` gegen den Anfrage-Body und
antwortet bei jeder Abweichung oder nicht unterstützten Version mit `400`.
Anspruchslose `2025`-Ära-POSTs werden von `isLegacyRequest` an einen zustandslosen
Transport pro Anfrage mit `enableJsonResponse: true` geroutet, sodass ältere
Clients exakt dieselben JSON-Antworten wie zuvor erhalten. Auf stdio pinnt
`serveStdio` pro Verbindung eine Instanz für die Ära, die die Verbindung eröffnet
(`server/discover` bzw. moderner Umschlag gegenüber `initialize`).
`tools/list`, `prompts/list`, `resources/list`, `resources/templates/list` und
`server/discover` tragen bei `2026-07-28`-Antworten `cacheScope: "public"`,
`ttlMs: 300000`; Ergebnisse mit Speicherinhalten bleiben `cacheScope: "private"`,
`ttlMs: 0`. Jede MCP-Anfrage protokolliert `mcp_request` (`method`, `era`,
`protocol_version`) und erhöht `bhgbrain_mcp_requests_total{era}`, damit Betreiber
verfolgen können, wann `2025`-Ära-Clients umgestiegen sind.

**Abbruch und Fortschritt:** Wenn ein Client die Verbindung trennt (HTTP-Socket
geschlossen oder stdio-Pipe beendet) oder `notifications/cancelled` sendet, stoppen
laufende Aufrufe von `import`, `repair` (`from-qdrant`, `re-embed` und `reconcile`),
`consolidate list` und `backup create` am nächsten sicheren Punkt — zwischen Batches
oder Seiten, nie mitten in einem Dual-Store-Schreibvorgang. Bereits festgeschriebene
Arbeit bleibt lesbar und durchsuchbar, und ein späteres `repair` beendet einen
gestoppten `re-embed`-, `reconcile`- oder `from-qdrant`-Lauf. `backup restore` wird nach Beginn der
Aktivierung nicht unterbrochen. Ein gestoppter Aufruf protokolliert `tool_cancelled`
mit `tool`, `duration_ms` und `units_completed` und erfasst `status="cancelled"` in
`bhgbrain_tool_calls_total`. `POST /tool/:name` bindet dasselbe Abbruchsignal an das
`close`-Ereignis der HTTP-Antwort; die CLI übergibt kein Signal. Trägt eine
`tools/call`-Anfrage `_meta.progressToken`, senden `import` und `repair` nach jedem
Batch oder jeder Seite `notifications/progress` (mit `total` für `import` und
`re-embed`; ohne `total` für `from-qdrant`, dessen Gesamtzahl vorab unbekannt ist).
Ohne Token gibt es keine Benachrichtigungen.

### Metriken

```bash
GET /metrics
```

Wenn `observability.metrics_enabled: true` (Standard `false`), gibt dies Metriken im
Prometheus-Textformat zurück: eine `# TYPE <name> <counter|gauge|histogram>`-Zeile einmal pro
Metrikname, gefolgt von `name{label="value",...} value`-Zeilen (der `{...}`-Teil entfällt bei Metriken
ohne Labels).

Sind Metriken deaktiviert, existiert die Route trotzdem — sie antwortet mit `503` und einer expliziten
Erklärung (`{"metrics_enabled": false, "message": "..."}`) statt mit Express' generischem
„Route nicht gefunden"-`404`, und der Server protokolliert beim Start einmalig ein
`metrics_disabled`-Ereignis, sodass „ist `/metrics` deaktiviert, oder gibt es das in diesem Build gar
nicht" nie mehrdeutig ist — weder bei einer Abfrage noch im Log.

| Metrik | Typ | Beschreibung |
|---|---|---|
| `bhgbrain_tool_calls_total` | Zähler | Monoton wachsende Zählung der Tool-Abschlüsse, mit den Labels `tool` (aus der festen Dispatch-Menge — ein unbekannter Name wird als `invalid_tool` gemeldet und erzeugt nie eine eigene Serie) und `status` (`ok`/`error`/`cancelled`). Anders als das Latenz-Histogramm unten setzt sich dieser Zähler nie zurück, sodass `error / total` allein aus diesem Zähler dauerhaft aussagekräftig bleibt – nicht nur über die letzten 1.000 Aufrufe. |
| `bhgbrain_mcp_requests_total` | Zähler | Monotone Zählung der auf `/mcp` und stdio bedienten MCP-Anfragen, mit Label `era` (`modern` für `2026-07-28`-Anfragen, `legacy` für `2025`-Ära-Anfragen). |
| `bhgbrain_tool_handler_ms_avg` | Histogramm | Durchschnittliche Tool-Handler-Latenz in Millisekunden, mit den Labels `tool` und `status`. Wird bei jedem Aufruf erfasst, auch bei Fehlern. |
| `bhgbrain_tool_handler_ms_p50` | Histogramm | 50. Perzentil der Tool-Handler-Latenz, mit den Labels `tool` und `status` |
| `bhgbrain_tool_handler_ms_p95` | Histogramm | 95. Perzentil der Tool-Handler-Latenz, mit den Labels `tool` und `status` |
| `bhgbrain_tool_handler_ms_p99` | Histogramm | 99. Perzentil der Tool-Handler-Latenz, mit den Labels `tool` und `status` |
| `bhgbrain_tool_handler_ms_sample_count` | Messuhr | Aktuelle Belegung des Rolling-Fensters (0-1000) für diese `tool`/`status`-Kombination — **nicht** monoton, da ältere Messungen aus dem Fenster fallen |
| `bhgbrain_tool_handler_ms_observations_total` | Zähler | Echte monotone Gesamtzahl aller je erfassten Tool-Handler-Latenzmessungen für diese `tool`/`status`-Kombination, unbeeinflusst vom Verdrängen im Rolling-Fenster |
| `embedding_embed_batch_ms_p95` | Histogramm | 95. Perzentil der Embedding-Batch-Latenz |
| `search_total_ms_p95` | Histogramm | 95. Perzentil der End-to-End-Suchlatenz |
| `search_result_count_avg` | Histogramm | Durchschnittliche Anzahl der pro `search`/`recall`-Aufruf zurückgegebenen Ergebnisse, mit `mode`-Label (`semantic`/`fulltext`/`hybrid`). Zählt nur modus-spezifische Ergebnisse - von `include_archived` angehängte archivierte Treffer sind ausgeschlossen. |
| `search_result_count_p50` | Histogramm | 50. Perzentil der Ergebnisanzahl, mit `mode`-Label |
| `search_result_count_p95` | Histogramm | 95. Perzentil der Ergebnisanzahl, mit `mode`-Label |
| `search_result_count_p99` | Histogramm | 99. Perzentil der Ergebnisanzahl, mit `mode`-Label |
| `search_result_count_sample_count` | Messuhr | Aktuelle Belegung des Rolling-Fensters, mit `mode`-Label |
| `search_result_count_observations_total` | Zähler | Echte monotone Gesamtzahl der `search_result_count`-Stichproben, mit `mode`-Label |
| `search_result_score_avg` | Histogramm | Durchschnittlicher zusammengesetzter Ergebnis-Score pro `search`/`recall`-Aufruf, mit `mode`-Label. Ein Sample pro Ergebnis; archivierte Treffer sind ausgeschlossen, da sie einen Platzhalter-Score (keinen Relevanz-Score) tragen. |
| `search_result_score_p50` | Histogramm | 50. Perzentil des zusammengesetzten Ergebnis-Scores, mit `mode`-Label |
| `search_result_score_p95` | Histogramm | 95. Perzentil des zusammengesetzten Ergebnis-Scores, mit `mode`-Label |
| `search_result_score_p99` | Histogramm | 99. Perzentil des zusammengesetzten Ergebnis-Scores, mit `mode`-Label |
| `search_result_score_sample_count` | Messuhr | Aktuelle Belegung des Rolling-Fensters, mit `mode`-Label |
| `search_result_score_observations_total` | Zähler | Echte monotone Gesamtzahl der `search_result_score`-Stichproben, mit `mode`-Label |
| `bhgbrain_memory_count` | Messuhr | Aktuelle Gesamt-Erinnerungsanzahl (bei Schreiben/Löschen aktualisiert) |
| `bhgbrain_rate_limit_buckets` | Messuhr | Aktive Rate-Limit-Verfolgungseimer |
| `bhgbrain_rate_limited_total` | Zähler | Gesamt rate-limitierte Anfragen |
| `bhgbrain_rate_limit_capacity_rejected_total` | Zähler | Gesamtzahl der Anfragen, die mit 429 abgelehnt wurden, weil die Rate-Limit-Eimer-Map bei `security.rate_limit_max_buckets` für eine tatsächlich neue Client-Identität voll war |
| `bhgbrain_http_origin_rejected_total` | Zähler | Gesamtzahl der HTTP-Anfragen, die von der Origin-/Host-Prüfung mit 403 `FORBIDDEN` abgelehnt wurden, mit Label `reason` (`origin` oder `host`) |
| `bhgbrain_qdrant_fanout_width` | Messuhr | Anzahl der Collections, auf die die zuletzt ausgeführte collectionslose `search`/`recall`-Abfrage aufgefächert hat, nach etwaiger Kürzung durch `qdrant.fanout.max_collections` |
| `bhgbrain_qdrant_fanout_truncated_total` | Zähler | Wird erhöht, wenn die Zielliste einer collectionslosen Abfrage auf `qdrant.fanout.max_collections` gekürzt wurde |
| `recall_zero_after_filter` | Zähler | Wird erhöht, wenn die defensive Nachprüfung von `recall` (Typ/Tags/`after`/`before`) nach dem Abruf ein Ergebnis entfernt, das der Speicher bereits als passend gemeldet hatte – ein Signal für Filter-Aushungerung, das im Normalfall bei 0 bleiben sollte |
| `search_zero_after_filter` | Zähler | Wird erhöht, wenn die defensive `after`/`before`-Nachprüfung von `search` nach dem Abruf ein Ergebnis entfernt, das der Speicher bereits als passend gemeldet hatte – ein Signal für Filter-Aushungerung, das im Normalfall bei 0 bleiben sollte |
| `search_embedding_degraded` | Zähler | Wird erhöht, wenn eine Suche vom semantischen Scoring zurückfällt, weil der Embedding-Provider oder der Vektorspeicher nicht verfügbar ist, mit `mode`-Label (`semantic`/`hybrid`). **Nicht** mit `namespace`-Label – ein unbegrenzter, vom Aufrufer kontrollierter Wert wird nie zu einem Metrik-Label (siehe unten). |
| `bhgbrain_metrics_dropped_series_total` | Zähler | Kumulative Zählung neuer Metrik-Serien, die die Registry ablehnte, weil sie bereits an ihrer festen Obergrenze war. Ab der ersten Abfrage vorhanden (bei `0`), sodass Sättigung sichtbar ist, ohne selbst eine Serie zu belegen. |
| `bhgbrain_metrics_registry_size` | Messuhr | Aktuelle Gesamtzahl unterschiedlicher Serien (Zähler + Histogramm-Familien) in der In-Process-Registry |

Zum Beispiel:

```
# TYPE bhgbrain_tool_handler_ms_p95 histogram
bhgbrain_tool_handler_ms_p95{tool="recall",status="ok"} 12
bhgbrain_tool_handler_ms_p95{tool="remember",status="error"} 340
```

Histogramme verwenden einen begrenzten Ringpuffer der letzten 1.000 Messungen **pro Label-Kombination**
(jede Tool-/Status-Kombination erhält also ihr eigenes 1.000-Messungen-Fenster) — die Belegung dieses
Rolling-Fensters wird als `_sample_count`-Messuhr ausgegeben, nie als `_count`-Zähler, damit ein Scraper
sie nicht für monoton hält; der `_observations_total`-Zähler daneben ist die tatsächliche monotone
Größe. Metriken sind nur im Prozess – es gibt keinen externen Push. Da Fehler jetzt in
`bhgbrain_tool_handler_ms` enthalten sind, spiegeln p95/p99 den langsamen Fehler-Tail wider (Timeouts,
geöffnete Circuit-Breaker usw.) und können höher ausfallen als bevor diese Metrik Fehler erfasste.

**Begrenzte Kardinalität:** Die gesamte In-Process-Registry (jeder Zähler und jede Histogramm-Familie
zusammen) ist auf eine feste Gesamtzahl von Serien begrenzt. Label-Werte, die sonst unbegrenzt wären –
ein unbekannter Tool-Name von einem REST-Aufrufer, der beliebige `/tool/:name`-Pfade abfragt, ein
Namespace, eine Collection – werden entweder vor der Verwendung als Label auf ein kleines, festes
Vokabular normalisiert (`invalid_tool` für einen unbekannten Tool-Namen) oder ganz aus dem Label-Set
weggelassen (Namespace/Collection), sodass keine Kombination vom Aufrufer kontrollierter Eingaben die
Registry unbegrenzt wachsen lassen kann. Ist die Obergrenze erreicht, wird eine tatsächlich neue Serie
abgelehnt statt angelegt (sichtbar über `bhgbrain_metrics_dropped_series_total`/
`bhgbrain_metrics_registry_size` oben); eine bereits verfolgte Serie ist davon nie betroffen.

### Anfragekorrelation und strukturierte Logs

Jede HTTP-Antwort trägt einen `X-Request-Id`-Header — übernommen aus einem eingehenden
`X-Request-Id`-Anfrage-Header, falls vorhanden (damit eine Anfrage über einen vorgeschalteten Proxy
hinweg nachverfolgbar bleibt), sonst neu generiert — und jede Log-Zeile, die der Server während der
Bearbeitung dieser Anfrage erzeugt (der Tool-Aufruf selbst und der abschließende Fehlerhandler bei
einem Fehlschlag), enthält dasselbe `request_id`-Feld, plus `client_id`, wenn ableitbar. Über MCP trägt
jeder Tool-Aufruf zusätzlich eine `call_id`.
Damit kann ein Betreiber jede Log-Zeile für genau eine fehlschlagende Anfrage aus einem belebten,
nebenläufigen Server herausfiltern — per Grep auf die für den Client sichtbare `request_id`
aus einem Header oder Fehler, nicht anhand eines Zeitfensters, in das mehrere gleichzeitige Aufrufe
gleichermaßen passen könnten.

Jede Log-Zeile trägt außerdem feste `service`/`version`-Basisfelder, und jede Ausnahme wird unter einem
einzigen `err`-Feld protokolliert (Typ, Nachricht, Stack und — wenn der zugrunde liegende `Error` mit
`{ cause }` konstruiert wurde — die in dieselbe Nachricht/denselben Stack eingefaltete Ursachenkette)
statt eines pro Aufrufstelle uneinheitlich benannten, abgeflachten `error`/`message`/`stack`-Felder-Sets.
Der eigene `code`/`retryable` eines `BrainError` wird auf dasselbe `err`-Objekt übertragen.

Die CLI (`bhgbrain ...`) schreibt ihre eigenen strukturierten Logs immer nach **stderr** und hält
**stdout** für das JSON-Ergebnis frei, das ein die Ausgabe des Befehls verarbeitendes Skript sauber
parsen können muss (spiegelt die bestehende Aufteilung von stdout/stderr des stdio-MCP-Transports
— siehe [stdio-Modus](#stdio-modus-mcp-über-stdinstdout)).

Ein Zustand, der für die gesamte Lebensdauer eines Prozesses gilt (z. B. „kein Bearer-Token
konfiguriert, dieser Server bedient also unauthentifizierten Datenverkehr"), wird einmal pro
Serverstart protokolliert, nicht einmal pro Anfrage — ein Loopback-Deployment, das Tausende von
Anfragen bedient, ertränkt seine Warn-Level-Logs nicht in derselben, tausendfach wiederholten Zeile.

---

## Sicherheit

### HTTP-Authentifizierung

Im HTTP-Modus erfordern Anfragen an alle Endpunkte außer `/health/live` und
`/health/ready` ein Bearer-Token — der vollständige Diagnose-Snapshot `/health` ist
wie jede andere Route authentifiziert (siehe
[Gesundheitszustand & Metriken](#gesundheitszustand--metriken)):

```
Authorization: Bearer <your-token>
```

Der Token-Wert wird aus der in `transport.http.bearer_token_env` genannten Umgebungsvariable gelesen (Standard: `BHGBRAIN_TOKEN`). Wenn die Umgebungsvariable nicht gesetzt ist, werden alle HTTP-Anfragen durchgelassen (eine Warnung wird protokolliert, aber Auth wird nicht durchgesetzt – für nur-Loopback-Bindungen ist dies akzeptabel).

Das übermittelte Token wird mit einem zeitkonstanten Vergleich (`crypto.timingSafeEqual`) gegen das konfigurierte Geheimnis geprüft, sodass eine Abweichung keine Zeitinformationen darüber preisgibt, welches Byte abweicht. Tokens mit einer anderen Länge als das konfigurierte Geheimnis schlagen sofort fehl (fail-closed), ohne den zeitkonstanten Vergleich zu versuchen.

Eine Anfrage ohne gültiges Token erhält `401` mit einer Bearer-Challenge nach RFC 6750 im `WWW-Authenticate`-Header: `Bearer realm="bhgbrain"`, wenn kein Token gesendet wurde, und `Bearer realm="bhgbrain", error="invalid_token"`, wenn ein Token gesendet und zurückgewiesen wurde. Die Challenge enthält keinen `resource_metadata`-Parameter — der Server ist kein OAuth-Resource-Server und stellt keine geschützten Ressourcen-Metadaten bereit. Der JSON-Fehlerbody bleibt unverändert.

**Fail-Closed für externe Bindungen:** Wenn der HTTP-Host nicht Loopback ist (nicht `127.0.0.1`, `localhost` oder `::1`) und kein Token konfiguriert ist, **verweigert der Server den Start**:

```
SECURITY: HTTP binding to "0.0.0.0" is externally reachable but no bearer token is configured...
```

Um unauthentifizierten externen Zugriff explizit zuzulassen (nicht empfohlen), setzen Sie:
```json
{ "security": { "allow_unauthenticated_http": true } }
```

Beim Start wird eine deutlich sichtbare Warnung protokolliert, wenn dies aktiv ist.

### Loopback-Durchsetzung

Standardmäßig werden nicht-Loopback-HTTP-Bindungen abgelehnt, noch bevor die Auth-Prüfung erfolgt:

```json
{ "security": { "require_loopback_http": true } }
```

Um an eine nicht-Loopback-Adresse zu binden (z. B. für Remote-Clients in einem LAN):
```json
{
  "transport": { "http": { "host": "0.0.0.0" } },
  "security": { "require_loopback_http": false }
}
```

Stellen Sie sicher, dass `BHGBRAIN_TOKEN` in dieser Konfiguration gesetzt ist.

### Freigabe von Operator-Tools

`security.expose_admin_tools` (Standard `false`) steuert, ob Operator-Aktionen, die
gespeicherte Daten ersetzen oder neu schreiben, für MCP- (HTTP und stdio) und
REST-Aufrufer freigegeben sind:

- **Zurückgehalten (`false`, Standard):** `repair` wird in MCP `tools/list` nicht
  aufgeführt (und ein Aufruf über MCP liefert denselben `-32602`-Protokollfehler
  „unbekanntes Tool" wie jedes unbekannte Tool; über REST liefert er `INVALID_INPUT`).
  `backup` akzeptiert nur `create` und `list`; `action: "restore"` wird mit
  `INVALID_INPUT` und einem Verweis auf die CLI abgelehnt. `backup create` und
  `backup list` bleiben aufrufbar, damit eine Sitzung vor riskanten Arbeiten eine
  Sicherung anlegen kann. Beachten Sie, dass jedes `backup create` weiterhin die
  Aufbewahrungsbereinigung ausführt (`backup.retention.max_count`/`max_age_days`).
- **Aktiviert (`true`):** `repair` und alle `backup`-Aktionen (`create`, `restore`,
  `list`) stehen MCP- und REST-Aufrufern zur Verfügung. Selbst dann ist `backup restore`
  über MCP und REST auf reguläre Dateien innerhalb von `<data_dir>/backups` beschränkt
  (siehe [Aus Sicherung wiederherstellen](#aus-sicherung-wiederherstellen)); nur die CLI
  darf aus einem beliebigen Pfad wiederherstellen.

Die CLI (`bhgbrain backup restore <path>`, `bhgbrain repair --re-embed`,
`bhgbrain repair --reconcile`, `bhgbrain repair --from-qdrant`) und direkte
`BackupService.create()`-Aufrufe (etwa ein
externer Cron-Job mit `bhgbrain backup create`) werden von dieser Einstellung nie
eingeschränkt. So geben Sie Operator-Tools frei:

```json
{ "security": { "expose_admin_tools": true } }
```

> **Hinweis zum Rollback:** Eine `config.json`, die erstmals (oder nach einer Änderung
> der Geräte-ID) von einer Version mit dieser Einstellung geschrieben wurde, enthält
> `security.expose_admin_tools`. Ältere Versionen validieren `config.json` mit einem
> strengen Schema und weisen diesen unbekannten Schlüssel zurück — löschen Sie
> `"expose_admin_tools"` aus `security`, bevor Sie auf ein älteres Image
> zurückwechseln. Bestehende `config.json`-Dateien werden bei einem normalen Start
> nicht neu geschrieben.

### Origin- und Host-Prüfungen

Jede HTTP-Route prüft `Origin` und (abhängig davon, ob ein Bearer-Token konfiguriert ist) `Host`, bevor Authentifizierung oder ein Handler läuft, damit eine Webseite nicht über DNS-Rebinding Erinnerungen auf einem Server ohne Token lesen, ändern oder löschen kann:

- **`Origin` (immer auf jeder Route geprüft):** Eine Anfrage ohne `Origin`-Header (jeder CLI- und Agent-MCP-Client) ist nicht betroffen. Ist `Origin` vorhanden, muss es ein Loopback-Origin (`http://localhost`, `http://127.0.0.1` oder `http://[::1]`, auf beliebigem Port) oder ein exakter Eintrag in `security.allowed_origins` (vollständige `scheme://host[:port]`-Werte, Standard `[]`) sein. Alles andere — einschließlich `Origin: null`, eines ungültigen Werts oder eines ähnlichen Namens wie `http://localhost.attacker.example` — wird mit HTTP `403` (`{ error: { code: "FORBIDDEN", retryable: false } }`) abgelehnt. Das gilt für `/mcp`, `/tool/:name`, `/resource`, `/metrics` und die Health-Probes gleichermaßen.
- **`Host` ohne Bearer-Token:** Auf jeder Bind-Adresse (`127.0.0.1` oder `0.0.0.0`) muss `Host` auf jeder Route außer `/health/live` und `/health/ready` `localhost`, `127.0.0.1` oder `[::1]` (beliebiger Port) sein oder in `security.allowed_hosts` stehen (Hostnamen ohne Port, Standard `[]`). Ein fehlender oder unerwarteter `Host` wird mit `403` abgelehnt. Die Health-Probes sind von der `Host`-Prüfung ausgenommen, damit Orchestratoren per IP-Adresse prüfen können, jedoch nicht von der `Origin`-Prüfung.
- **`Host` mit Bearer-Token:** `Host` wird nicht geprüft, solange `security.allowed_hosts` leer ist; wenn Sie diese Liste füllen, muss `Host` ein Loopback-Name oder in dieser Liste enthalten sein.

Ablehnungen werden auf `warn` protokolliert (`origin_rejected` oder `host_rejected`, mit dem abgelehnten Wert und Pfad) und in `bhgbrain_http_origin_rejected_total{reason="origin"|"host"}` gezählt. Es werden keine `Access-Control-Allow-*`-Header (CORS) hinzugefügt.

**Fehlerbehebung bei `403 FORBIDDEN`:** Prüfen Sie das Server-Log auf `origin_rejected` oder `host_rejected`, um den abgelehnten Wert zu sehen. Fügen Sie ein legitimes Browser-/Tool-Origin (z. B. `"https://tools.example"`) zu `security.allowed_origins` hinzu oder einen Nicht-Loopback-Hostnamen, unter dem ein offener Server erreicht wird (z. B. `"nas"` für `http://nas:3721`), zu `security.allowed_hosts` und starten Sie neu.

### Proxy-Vertrauen

`security.trust_proxy` (Standard `false`) wird direkt an Express' `app.set('trust proxy', ...)` übergeben und bestimmt damit, wie `req.ip` abgeleitet wird und auf welche Identität der Rate-Limiter sich stützt. Erlaubt sind `false`, eine positive Hop-Anzahl oder ein Array vertrauenswürdiger Proxy-IPs/-Subnetze — **das alte boolesche `true` ("jedem Hop vertrauen") wird nicht mehr akzeptiert** und schlägt bei der Konfigurationsvalidierung mit einem Migrationshinweis fehl, weil es einem aufrufer-gesetzten *linkesten* `X-Forwarded-For`-Eintrag erlaubt, seine eigene Client-Identität zu wählen — selbst hinter genau einem echten Reverse-Proxy-Hop:

- **Deaktiviert (Standard, `false`):** `req.ip` ist der direkte Socket-Peer. Das ist für die dokumentierte, nur-Loopback-Bereitstellung korrekt. Steht dennoch ein Reverse-Proxy davor, werden alle proxierten Clients auf die einzelne IP des Proxys zusammengefasst, und vom Aufrufer gesetzte `X-Forwarded-For`-Header werden ignoriert (sie können also nicht zum Aufsplitten oder Umgehen von Rate-Limits gefälscht werden).
- **Hop-Anzahl (eine positive Ganzzahl):** vertraut genau so vielen server-nächsten Reverse-Proxy-Hops. Mit `1` hinter einem vertrauenswürdigen Reverse-Proxy löst sich `req.ip` auf den rechtesten (server-nächsten) `X-Forwarded-For`-Eintrag auf — den, den Ihr Proxy tatsächlich gesetzt hat —, nicht auf ein beliebiges, aufrufer-gesetztes linkes Präfix.
- **Subnetz-/Adressliste (ein Array von Strings):** vertraut nur Hops, deren Adresse einer der angegebenen IPs oder CIDR-Subnetze entspricht (z. B. `["10.0.0.0/8"]`), das übliche Express-/`proxy-addr`-Format.

```json
{ "security": { "trust_proxy": 1 } }
```

```json
{ "security": { "trust_proxy": ["10.0.0.0/8"] } }
```

Migration von einem bestehenden `"trust_proxy": true`: ersetzen Sie es durch die Hop-Anzahl Ihrer tatsächlichen Reverse-Proxy-Kette (meist `1` für einen einzelnen Load Balancer oder Ingress vor dem Server) oder das/die vertrauenswürdige(n) Subnetz(e), in dem/denen dieser läuft.

### Rate Limiting

HTTP-Anfragen werden pro Client-IP-Adresse rate-limitiert:

- Standard: 100 Anfragen pro Minute (`security.rate_limit_rpm`)
- Rate-Limit-Status ist auf die vertrauenswürdige IP geknüpft, wie oben über `security.trust_proxy` abgeleitet (nicht den `x-client-id`-Header)
- Überschreitende Clients erhalten HTTP 429 mit `{ error: { code: "RATE_LIMITED", retryable: true } }`
- Anfragen ohne ableitbare Client-IP schlagen fail-closed mit HTTP 400 (`INVALID_INPUT`) fehl, statt sich einen gemeinsamen Ausweich-Bucket zu teilen
- Antwortheader enthalten `X-RateLimit-Limit` und `X-RateLimit-Remaining`
- Die Eimer-Map hat eine harte Kapazität, `security.rate_limit_max_buckets` (Standard 10.000). Abgelaufene Eimer werden unabhängig alle 30 Sekunden über einen `unref`'ten Timer bereinigt (nicht opportunistisch an eingehende Anfragen gekoppelt, sodass die Bereinigung auch bei ausbleibendem Traffic weiterläuft). Bei erreichter Kapazität läuft ein letzter Sweep, bevor eine tatsächlich neue Client-Identität mit HTTP 429 (`{ error: { code: "RATE_LIMITED", retryable: true } }`) abgelehnt wird, statt die Map weiter wachsen zu lassen — ein bereits bekannter Client ist davon nie betroffen.
- Der Rate-Limit-Status ist pro Server-/Middleware-Instanz gekapselt, sodass unabhängige Instanzen (z. B. in Tests) sich nie Buckets teilen

### Begrenzung der Anfragegröße

HTTP-Anfrage-Bodies sind auf `security.max_request_size_bytes` begrenzt (Standard 1 MB = 1.048.576 Bytes). Zu große Anfragen erhalten HTTP 413.

### Log-Redigierung

Wenn `security.log_redaction: true` (Standard), werden in der Log-Ausgabe erscheinende Bearer-Tokens redigiert. Logs über Authentifizierungsfehler zeigen nur eine verkürzte Vorschau ungültiger Tokens. Erinnerungsinhaltsfelder (`content`, `preview`, `summary` sowie jedes verschachtelte `*.content`) werden auf dieselbe Weise aus der strukturierten Log-Ausgabe redigiert — durchgesetzt über die konfigurierten Redact-Pfade des Loggers, nicht durch Auslassung an einzelnen Log-Aufrufstellen.

### Geheimnis-Erkennung im Inhalt

Die Schreibpipeline scannt alle eingehenden Speicherinhalte auf Anmeldedaten und Geheimnisse vor der Speicherung. Alle Inhalte, die Anmeldedaten-Mustern entsprechen, werden mit `INVALID_INPUT` abgelehnt. Dies gilt für alle Tools und Transporte.

---

## MCP-Ressourcen

BHGBrain stellt zusätzlich zu Tools MCP-Ressourcen (lesbar über `ReadResource`) bereit.

### Statische Ressourcen

| URI | Name | Beschreibung |
|---|---|---|
| `memory://list` | Erinnerungsliste | Cursor-paginierte Liste von Erinnerungen (neueste zuerst) |
| `memory://inject` | Sitzungs-Inject | Budgetierter Kontextblock für Auto-Inject (Kategorien + top Erinnerungen) |
| `category://list` | Kategorien | Alle Kategorien mit Vorschau |
| `collection://list` | Sammlungen | Alle Sammlungen mit Erinnerungsanzahl |
| `health://status` | Gesundheitsstatus | Vollständiger Gesundheits-Snapshot |

### Ressourcen-Templates (Parametrisiert)

| URI-Template | Name | Beschreibung |
|---|---|---|
| `memory://{id}` | Erinnerungsdetails | Vollständiger Erinnerungsdatensatz per UUID |
| `memory://{id}/revisions` | Erinnerungsrevisionen | Revisionsverlauf einer Erinnerung, neueste zuerst |
| `memory://inject/{hint}` | Sitzungs-Inject (mit Hinweis) | Budgetierter Kontextblock, dessen Erinnerungsabschnitt per hybrider Relevanz zum Hinweis statt nach Aktualität ausgewählt wird |
| `category://{name}` | Kategorie | Vollständiger Kategorieninhalt nach Name |
| `collection://{name}` | Sammlung | Erinnerungen in einer bestimmten Sammlung |

### Ressourcenlisten-Änderungsbenachrichtigungen (list_changed)

Über den stdio-Transport deklariert BHGBrain die MCP-Fähigkeit `resources.listChanged`. Nachdem ein
`collections`-Aufruf mit `action: "create"` oder `"delete"` bzw. ein
`category`-Aufruf mit `action: "set"` oder `"delete"` erfolgreich war, sendet der
Server eine `notifications/resources/list_changed`-Benachrichtigung, damit ein
verbundener Client weiß, dass sich `collection://list` / `category://list` geändert
haben, statt sich auf eine veraltete zwischengespeicherte Kopie zu verlassen.
Lesende Aktionen (`list`, `get`) und fehlgeschlagene Mutationen lösen niemals eine
Benachrichtigung aus; auch einfache Speicherschreibvorgänge (`remember`, `forget`
usw.) tun dies nicht — `memory://list` ändert sich dafür bei jedem Aufruf zu häufig.
Die Fähigkeit wird nur dort deklariert, wo sie auch zugestellt wird: Der
zustandslose Streamable-HTTP-`/mcp`-Transport deklariert `resources.listChanged`
nicht (und sendet die Benachrichtigung niemals, da seine Anfragen keine Verbindung
offenhalten); ein HTTP-Client sieht daher im `initialize`-Ergebnis des Servers eine
leere `resources`-Fähigkeit.

`category://list` und `collection://list` (sowie die eigene `memories`-Seite von
`collection://{name}`, dokumentiert weiter unten unter `memory://list`) werden
ebenfalls innerhalb von `defaults.max_response_chars` zusammengestellt und melden
jeweils `truncated: true`, wenn eine große Anzahl von Zeilen weggelassen werden musste,
um das Budget einzuhalten — dasselbe Muster wie bei den `results` von `recall`,
konsequent auf jede listenförmige Ressource angewendet.

### `memory://list` — Paginierte Erinnerungsauflistung

Abfrageparameter:
- `namespace` — aufzulistender Namensraum (Standard: `global`)
- `limit` — Seitengröße, 1–100 (Standard: 20)
- `cursor` — undurchsichtiger Cursor aus vorheriger Antwort für Paginierung

Antwort:
```json
{
  "items": [/* MemoryRecord-Objekte */],
  "cursor": "2026-03-15T12:00:00.000Z|<uuid>",
  "total_results": 1234,
  "truncated": true
}
```

Die Paginierung verwendet zusammengesetzte Cursor (`created_at|id`) für stabile Sortierung. Gleichstände mit demselben Zeitstempel werden durch die ID aufgelöst, sodass keine Zeile über Seiten hinweg übersprungen oder dupliziert wird.

Die Seite (bereits durch `limit` begrenzt) wird zusätzlich innerhalb von
`defaults.max_response_chars` zusammengestellt, genauso wie die `results` von `recall` —
große `items` (lange `content`-Felder) können `items.length` selbst auf der letzten
Seite kleiner als `limit` machen. `truncated` ist `true`, sobald einer der beiden
Gründe zutrifft (es gibt weitere Seiten, oder diese Seite selbst musste nachfolgende
Einträge weglassen), und `cursor` setzt immer beim letzten tatsächlich in `items`
enthaltenen Eintrag fort, sodass ein budgetbedingtes Kürzen niemals dazu führt, dass
die nächste Seite stillschweigend eine Erinnerung überspringt.

`memory://list` und `memory://{id}` wenden dieselbe Lifecycle-Sichtbarkeitsregel wie `search`/`recall` an: Eine abgelaufene, verfallsberechtigte `T2`/`T3`-Erinnerung wird ausgeschlossen (Abfragen über `memory://{id}` liefern `NOT_FOUND`). `T0`- und `T1`-Erinnerungen bleiben unabhängig von einem vorübergehenden Ablauf sichtbar.

### `memory://inject` — Sitzungskontext-Injektion

Die Inject-Ressource erstellt einen budgetierten Text-Payload für die Einbettung in ein LLM-Kontextfenster:

1. Kategorieninhalte werden zuerst vorangestellt (vollständiger Inhalt, in Reihenfolge),
   begrenzt auf ihren reservierten Budgetanteil:
   `(1 - auto_inject.memory_budget_fraction) × Budget`. Was Kategorien ungenutzt
   lassen, fließt in den Erinnerungsabschnitt unten (keine Verschwendung).
2. **Angepinnte Erinnerungen werden als Nächstes immer eingeschlossen**, vor der
   Auswahl nach Aktualität/Relevanz, unabhängig davon, wo sie sonst eingestuft
   würden (siehe [Erinnerungen für garantierte Injektion anpinnen](#erinnerungen-für-garantierte-injektion-anpinnen)
   unten).
3. Erinnerungen werden in das verbleibende Budget angehängt (Inhalt oder
   Zusammenfassung je nach verfügbarem Platz) — immer mindestens
   `auto_inject.memory_budget_fraction × Budget`, sofern Erinnerungen existieren,
   sodass Kategorieninhalt den Erinnerungsabschnitt nicht mehr aushungern kann.
   - `memory://inject` (ohne Hinweis): oberste Erinnerungen nach **Aktualität**,
     unverändert gegenüber vor dieser Option.
   - `memory://inject/{hint}`: oberste Erinnerungen nach **hybrider Relevanz** zum
     Hinweis (siehe unten).
   - Eine Erinnerung, die sowohl angepinnt ist als auch hier unabhängig ausgewählt
     würde, wird (per ID) aus diesem Schritt ausgeschlossen, sodass sie genau
     einmal erscheint und keinen zusätzlichen Platz von `auto_inject_limit`
     verbraucht.
4. Der Payload wird bei `auto_inject.max_chars` abgeschnitten, interpretiert gemäß
   `auto_inject.budget_unit` (Standard 30.000 Zeichen). Dies gilt auch für
   angepinnten Inhalt: Übersteigen die angepinnten Erinnerungen eines Namespace
   allein den reservierten Anteil des Erinnerungsabschnitts, werden sie wie jeder
   andere Inhalt pro Eintrag abgeschnitten, und `truncated` ist `true`.

Abfrageparameter:
- `namespace` — Namensraum für den Inject (Standard: `global`)

Antwort:
```json
{
  "content": "## company-standards (company-values)\n...\n## api-contracts (architecture)\n...\n- [semantic] Our auth service uses JWT...\n",
  "truncated": false,
  "total_results": 42,
  "categories_count": 2,
  "memories_count": 10
}
```

Das Berühren einer Erinnerung über `memory://{id}` erhöht deren Zugriffsanzahl und plant einen verzögerten Flush.

### `memory://inject/{hint}` — Relevanzbasierte Sitzungsinjektion

Eine parametrisierte Variante von `memory://inject`, die den Erinnerungsabschnitt per
**hybrider Relevanz zu einem übergebenen Hinweis** (Aufgabenphrase, Repo-Name oder
Thema) statt nach Aktualität auswählt:

- Der Hinweis ist ein URI-Pfadsegment: einmal URI-dekodiert, getrimmt und auf 500
  Zeichen begrenzt (dasselbe Limit wie `search`/`recall` für eine Abfrage), bevor er
  die hybride Suche über den aufgelösten Namensraum steuert.
- Die Auswahl verwendet dasselbe Composite-/RRF-Ranking, dieselbe
  Ablauffilterung und dasselbe Top-K-Limit (`defaults.auto_inject_limit`) wie ein
  normaler `search`/`recall`-Aufruf. Anders als der Pfad ohne Hinweis
  **zeichnet ein Lesevorgang mit Hinweis Zugriffe auf** — er ist in jeder relevanten
  Hinsicht ein Recall.
- Ist der Embedding-Anbieter nicht verfügbar, degradiert die Auswahl elegant auf den
  Volltext-Zweig — das Payload wird trotzdem erzeugt, nur ohne den semantischen Beitrag.
- Ein leerer Hinweis (nach dem Trimmen leer) fällt auf das oben beschriebene
  Aktualitätsverhalten zurück.
- **Near-Duplicate-Unterdrückung**: Ist `auto_inject.dedup_suppression` `true`
  (Standard), wird ein Kandidat übersprungen, dessen Vektorähnlichkeit zu einer
  bereits ausgewählten Erinnerung `deduplication.similarity_threshold` überschreitet;
  das freigewordene Budget geht an den nächsten unterschiedlichen Kandidaten.
  **Angepinnte Erinnerungen sind davon in beide Richtungen ausgenommen**: Zwei
  einander stark ähnliche angepinnte Erinnerungen werden beide injiziert (nie
  gegenseitig unterdrückt), und eine angepinnte Erinnerung unterdrückt niemals
  einen nach Relevanz ausgewählten Kandidaten, der ihr zufällig stark ähnelt —
  und wird auch nicht durch ihn unterdrückt.

Beispiel: `memory://inject/deploy%20to%20production` bedingt die Auswahl auf
"deploy to production".

Die Antwortstruktur ist identisch zu `memory://inject`.

### Erinnerungen für garantierte Injektion anpinnen

`memory://inject` und `memory://inject/{hint}` wählen ihren Erinnerungsabschnitt
normalerweise nach Aktualität oder Relevanz aus, was bedeutet, dass eine
bestimmte Tatsache nur dann in den injizierten Kontext gelangt, wenn sie gut
genug eingestuft wird — eine kritische Betriebsregel („immer pnpm verwenden,
niemals npm") kann stillschweigend herausfallen, wenn nichts kürzlich darauf
verwiesen hat und sie nicht zum aktuellen Hinweis passt. **Anpinnen** schließt
diese Lücke: Eine angepinnte Erinnerung wird immer in den Erinnerungsabschnitt
aufgenommen, unabhängig von ihrer Einstufung nach Aktualität oder Relevanz.

- **Setzbar über `remember`** beim Schreiben (`pinned: true`/`false`) — bei
  einem Dedup-`UPDATE` bleibt der bestehende Pin-Status der Erinnerung erhalten,
  wenn `pinned` weggelassen wird, sodass eine Inhaltskorrektur eine kritische
  Tatsache nicht stillschweigend entpinnt; zum Ändern explizit angeben.
- **Setzbar über `tag`** als dedizierter, leichtgewichtiger Umschalter
  (`pinned: true`/`false`), der weder den Inhalt berührt noch dessen erneute
  Übermittlung erfordert.
- **Pro Namespace begrenzt**: `defaults.pin_limit_per_namespace` (Standard `20`)
  begrenzt, wie viele Erinnerungen gleichzeitig angepinnt sein können,
  durchgesetzt beim Schreiben. Wird die Obergrenze beim Anpinnen überschritten,
  wird `INVALID_INPUT` zurückgegeben — zuerst eine andere Erinnerung entpinnen,
  um Platz zu schaffen.
- **Nutzt das vorhandene Budget des Erinnerungsabschnitts**
  (`auto_inject.memory_budget_fraction`-Anteil) — es gibt kein separates
  Kontingent. Übersteigt angepinnter Inhalt allein diesen Anteil, wird er wie
  jeder andere Inhalt pro Eintrag abgeschnitten, und das `truncated`-Flag des
  Payloads wird gesetzt.
- **Von der Near-Duplicate-Unterdrückung ausgenommen** in beide Richtungen
  (siehe oben).
- **Keine Auswirkung auf `search`/`recall`**: `pinned` erscheint nie in
  `SearchResult` und beeinflusst weder Ranking noch Reihenfolge — dies
  unterscheidet sich bewusst von der Aufbewahrungsstufe `T0`, die nur
  Aufbewahrung/Ranking beeinflusst und selbst keine Garantie für die
  Injektions-Aufnahme bietet. Eine Erinnerung kann `T0` und angepinnt sein,
  `T0` und nicht angepinnt, oder jede beliebige Stufe und angepinnt — beide sind
  orthogonal.
- **Abschaltbar**: `auto_inject.pinned_enabled: false` (Standard `true`)
  deaktiviert den Schritt zur Aufnahme angepinnter Erinnerungen vollständig —
  beide Inject-Vorlagen verhalten sich dann, als wäre keine Erinnerung
  angepinnt. Die Obergrenze pro Namespace wird unabhängig von diesem Schalter
  weiterhin beim Schreiben durchgesetzt.
- **Dauerhaft**: Der Pin-Status wird im Qdrant-Payload persistiert und durch
  `repair --mode from-qdrant` sowie die geräteübergreifende Synchronisation
  wiederhergestellt, sodass er einen SQLite-Wiederaufbau übersteht.

### `memory://{id}/revisions` — Revisionsverlauf

Liefert den aufgezeichneten Revisionsverlauf einer Erinnerung, neueste zuerst, unter denselben Sichtbarkeitsregeln wie `memory://{id}` (`NOT_FOUND` bei unbekannter oder durch Sichtbarkeitsregeln ausgeschlossener Erinnerung). Nur T0-Erinnerungen sammeln Revisionen (siehe [T0-Revisionsverlauf](#t0-revisionsverlauf)), andere Stufen liefern eine leere Liste.

Antwort:
```json
{
  "id": "<uuid>",
  "revisions": [
    { "id": 2, "memory_id": "<uuid>", "revision": 2, "content": "...", "updated_at": "2026-03-15T12:00:00.000Z", "updated_by": "client-a" },
    { "id": 1, "memory_id": "<uuid>", "revision": 1, "content": "...", "updated_at": "2026-03-10T09:00:00.000Z", "updated_by": "client-a" }
  ],
  "truncated": false
}
```

`revisions` wird innerhalb von `defaults.max_response_chars` zusammengestellt, genauso
wie die `results` von `recall` — `truncated: true` markiert eine Antwort, bei der
nachfolgende (ältere) Revisionen bei einer Erinnerung mit langer Historie weggelassen
werden mussten.

Für stdio-Clients ohne Ressourcen-Unterstützung liefert das Tool `revisions_list` dieselben Daten (siehe [MCP-Tools-Referenz](#mcp-tools-referenz)).

---

## MCP-Prompts

BHGBrain deklariert die MCP-Fähigkeit `prompts` und stellt neben Tools und
Ressourcen zwei Prompts über `ListPrompts`/`GetPrompt` bereit:

| Prompt | Argumente | Beschreibung |
|---|---|---|
| `bootstrap-interview` | `section` (optional, `1`–`10`) | Führt durch das Bootstrap-Interview über das `bootstrap`-Tool. Ohne `section` gibt es eine Übersicht aller Abschnitte; mit `section` springt man direkt zu dessen Fragen. Eine ungültige oder außerhalb des Bereichs liegende `section` wird als JSON-RPC-InvalidParams-Fehler abgelehnt. |
| `session-context` | `hint` (optional) | Liefert denselben budgetierten `memory://inject`- (bzw. `memory://inject/{hint}`-) Kontextblock als einzelne Prompt-Nachricht, zum Vorbereiten einer neuen Sitzung. |

Beide Prompts liefern eine einzelne Nachricht mit Rolle `user`. Für Clients ohne
Prompt-Unterstützung ist dieselbe Funktionalität direkt über das `bootstrap`-Tool
bzw. die `memory://inject`-Ressource erreichbar — die Prompts sind eine
Auffindbarkeits-Schicht, kein neues Verhalten.

Beispiel:

```json
// Verfügbare Prompts auflisten
{ "method": "prompts/list" }

// Direkt zu Abschnitt 3 des Bootstrap-Interviews springen
{ "method": "prompts/get", "params": { "name": "bootstrap-interview", "arguments": { "section": "3" } } }

// Sitzungskontext-Block, thematisch fokussiert
{ "method": "prompts/get", "params": { "name": "session-context", "arguments": { "hint": "deploy to production" } } }
```

---

## Onboarding

BHGBrain bietet drei Wege, um Ihr Arbeitsprofil aufzubauen – von vollständig geführt bis zum Massenimport.

### Option 1: Interaktives Bootstrap-Tool (empfohlen)

Das `bootstrap`-MCP-Tool führt direkt innerhalb von BHGBrain ein zustandsbehaftetes 10-Abschnitte-Interview durch. Es verfolgt den Fortschritt, speichert währenddessen Erinnerungen und unterstützt Pause/Fortsetzung über Sitzungen hinweg.

```json
// Interview starten (oder fortsetzen)
{ "name": "bootstrap", "arguments": { "action": "start" } }

// Antworten für einen Abschnitt einreichen
{ "name": "bootstrap", "arguments": { "action": "submit", "section": 1, "answers": "Jane Doe, CTO at Acme Corp..." } }

// Fortschritt abfragen
{ "name": "bootstrap", "arguments": { "action": "status" } }

// Einen Abschnitt erneut durchführen — reset ist destruktiv (löscht die
// Erinnerungen des Abschnitts dauerhaft) und erfordert einen exakten
// Bestätigungswert
{ "name": "bootstrap", "arguments": { "action": "reset", "section": 3, "confirm": "RESET" } }
```

Das Tool gibt nach jeder Einreichung die Fragen des nächsten Abschnitts zurück, sodass der Agent das Gespräch natürlich führen kann. Sitzungen bleiben in SQLite erhalten — Sie können Ihren Client schließen und später dort weitermachen, wo Sie aufgehört haben.

### Option 2: Massenimport eines Profils

Wenn Sie bereits ein vollständiges Profildokument haben (aus einem früheren Bootstrap, einem Wiki oder strukturierten Notizen), nutzen Sie das `import`-Tool, um es in einem Schritt einzulesen:

```json
// Ein 10-Abschnitte-Bootstrap-Profil importieren
{ "name": "import", "arguments": { "format": "profile", "content": "## 1. Identity & Role\n..." } }

// Beliebiges Markdown als Erinnerungen importieren
{ "name": "import", "arguments": { "format": "freeform", "content": "## Architecture\nWe use microservices..." } }

// Vorschau dessen, was gespeichert würde, ohne zu schreiben
{ "name": "import", "arguments": { "format": "profile", "content": "...", "dry_run": true } }
```

Das Tool zerlegt das Dokument in einzelne Erinnerungen mit der pro Abschnitt korrekten Collection, Stufe, Typ, Wichtigkeit und Tags. Die Duplikaterkennung greift dabei — ein erneuter Import nach Aktualisierungen ist gefahrlos möglich.

### Option 3: Manueller Bootstrap-Prompt

`BootstrapPrompt.txt` enthält einen eigenständigen Interview-Prompt, den Sie in jede beliebige KI-Unterhaltung einfügen können. Der Agent interviewt Sie Abschnitt für Abschnitt und ruft für jede Tatsache `bhgbrain.remember` auf. Dies funktioniert mit jedem MCP-verbundenen Client, ohne dass die Tools `bootstrap` oder `import` benötigt werden.

### Was es abdeckt

Alle drei Methoden durchlaufen dieselben 10 Abschnitte:

| Abschnitt | Was erfasst wird |
|---|---|
| 1. Identität & Rolle | Name, Titel, primäre vs. kundenorientierte Rollen |
| 2. Verantwortlichkeiten | Was Sie verantworten, was Sie beeinflussen |
| 3. Ziele | 30-Tage-, Quartals- und Jahresziele |
| 4. Kommunikationsstil | Wie Sie Informationen präsentiert haben möchten |
| 5. Arbeitsmuster | Strategisches Denken vs. Ausführungsfenster |
| 6. Tools & Systeme | Informationsquellen, wichtige Plattformen |
| 7. Unternehmens- & Entitätskarte | Jede Organisation, Kunde, Produkt und Beziehung |
| 8. GitHub / Repository-Struktur | Organisationen, Repos, wem was gehört |
| 9. Mandanten- & Umgebungskarte | Azure-Mandanten, Entwicklung/Staging/Produktion |
| 10. Betriebsregeln | Namenskonventionen, Disambiguierung, Standardannahmen |

**Bootstrap-Erinnerungen werden standardmäßig T0.** Über den Bootstrap-Ablauf aufgenommene Inhalte werden mit der passenden Quelle getaggt (`agent` für das Bootstrap-Tool, `import` für den Massenimport) und gemäß der Abschnitts-Zuordnungstabelle einer Stufe zugewiesen.

---

## CLI-Referenz

```bash
# Speicheroperationen
bhgbrain list                         # Aktuelle Erinnerungen auflisten (neueste zuerst)
bhgbrain search <query>               # Hybridsuche
bhgbrain show <id>                    # Vollständige Erinnerungsdetails anzeigen
bhgbrain forget <id>                  # Erinnerung dauerhaft löschen

# Stufenverwaltung
bhgbrain tier show <id>               # Stufe, Ablauf, Zugriffsanzahl für eine Erinnerung anzeigen
bhgbrain tier set <id> <T0|T1|T2|T3> # Aufbewahrungsstufe einer Erinnerung ändern
bhgbrain tier list --tier T0          # Alle Erinnerungen in einer bestimmten Stufe auflisten

# Archivverwaltung
bhgbrain archive list                 # Archivierte (gelöschte) Erinnerungszusammenfassungen auflisten
bhgbrain archive search <query>       # Archiv per Text durchsuchen
bhgbrain archive restore <id>         # Archivierte Erinnerung als neue T2-Erinnerung wiederherstellen

# Statistiken und Diagnosen
bhgbrain stats                        # DB-Statistiken, Sammlungsübersicht
bhgbrain stats --by-tier              # Erinnerungsanzahl aufgeteilt nach Aufbewahrungsstufe
bhgbrain stats --expiring             # Erinnerungen anzeigen, die in den nächsten 7 Tagen ablaufen
bhgbrain health                       # Vollständige Systemgesundheitsprüfung

# Garbage Collection (archiviert + löscht abgelaufene T2/T3; T1 wird als
# reviewCandidates ausgewiesen statt gelöscht; Qdrant-Kompaktierung läuft
# automatisch, sobald der Anteil gelöschter Vektoren einer betroffenen
# Collection den konfigurierten Schwellenwert überschreitet — siehe
# retention.compaction_deleted_threshold)
bhgbrain gc                           # Bereinigung ausführen
bhgbrain gc --dry-run                 # Kandidaten und Review-Elemente anzeigen, ohne zu löschen
bhgbrain gc --tier T3                 # Nur T3-Erinnerungen bereinigen

# Gedächtnis-Destillation (verschmilzt T2/T3-episodische Erinnerungen per
# LLM-Aufruf zu T1-semantischen Erinnerungen — siehe Gedächtnis-Destillation.
# Standardmäßig deaktiviert; erfordert retention.distillation.enabled: true
# und einen Extraktions-API-Schlüssel)
bhgbrain distill                      # Destillation ausführen
bhgbrain distill --dry-run            # Kandidaten-Cluster anzeigen, ohne LLM aufzurufen oder zu schreiben/archivieren

# Audit-Protokoll
bhgbrain audit                        # Aktuelle Audit-Einträge anzeigen

# Reparatur (Multi-Geräte-Wiederherstellung)
bhgbrain repair --from-qdrant                # Lokale SQLite aus Qdrant wiederherstellen (standardmäßig nur Erinnerungen des aktuellen Geräts)
bhgbrain repair --from-qdrant --all-devices  # Aus den Erinnerungen aller Geräte wiederherstellen, nicht nur des aktuellen

# Reparatur (Migration des Einbettungsmodells — siehe Migration des Einbettungsmodells)
bhgbrain repair --re-embed                   # Vektoren mit veraltetem Embedding-Stempel migrieren
bhgbrain repair --re-embed --dry-run         # Vorschau, wie viele Zeilen betroffen wären
bhgbrain repair --re-embed --include-legacy  # Auch Zeilen ohne jeden Stempel einbeziehen
bhgbrain repair --re-embed --batch-size 100  # Batch-Größe anpassen (Standard 50)

# Reparatur (veraltete Vektor-Sync-Flags — gegen Qdrant verifizieren, nur Fehlendes neu einbetten)
bhgbrain repair --reconcile                  # vector_synced-Flags für in Qdrant bestätigte Vektoren setzen (ohne Re-Embedding), Rest neu aufbauen
bhgbrain repair --reconcile --dry-run        # Vorschau, wie viele Erinnerungen als unsynchronisiert markiert sind

# Kategorieverwaltung
bhgbrain category list                # Alle Kategorien auflisten
bhgbrain category get <name>          # Kategorieninhalt anzeigen
bhgbrain category set <name>          # Kategorieninhalt setzen/aktualisieren (interaktiv)
bhgbrain category delete <name>       # Kategorie löschen

# Sicherungsverwaltung
bhgbrain backup create                # Sicherung im Datenverzeichnis erstellen
bhgbrain backup list                  # Alle bekannten Sicherungen auflisten
bhgbrain backup restore <path>        # Aus einer .bhgb-Sicherungsdatei wiederherstellen

# Serververwaltung
bhgbrain server start                 # MCP-Server starten
bhgbrain server status                # Prüfen, ob der Server läuft und gesund ist
bhgbrain server token                 # Neues zufälliges Bearer-Token generieren
```

---

## MCP-Tools-Referenz

BHGBrain stellt 21 MCP-Tools bereit (20, wenn `security.expose_admin_tools` auf dem
Standardwert `false` steht und `repair` für MCP zurückgehalten wird). Alle Tools
validieren Eingaben mit Zod-Schemas und geben strukturiertes JSON zurück. Fehler
verwenden einen konsistenten Umschlag:

```json
{
  "error": {
    "code": "INVALID_INPUT | NOT_FOUND | CONFLICT | AUTH_REQUIRED | RATE_LIMITED | EMBEDDING_UNAVAILABLE | INTERNAL",
    "message": "Menschenlesbare Beschreibung",
    "retryable": true
  }
}
```

Ein unerwarteter Fehler wird als `INTERNAL` gemeldet. Er ist `retryable: false`, wenn
eine nachgelagerte Abhängigkeit (Qdrant oder der Embedding-Anbieter) die Anfrage dauerhaft
mit einem HTTP-4xx-Status außer `408`/`429` abgelehnt hat — ein erneuter Versuch desselben
Aufrufs kann nicht gelingen; die Ursache steht im `tool_error`-Ereignis des Serverlogs.
Andere unerwartete Fehler bleiben `retryable: true`.

> **Breaking Changes (1.35.0):**
> - **Operator-Aktionen standardmäßig zurückgehalten:** `security.expose_admin_tools`
>   steht standardmäßig auf `false`. `repair` wird über MCP/REST nicht mehr aufgeführt
>   oder ausgeführt, und `backup` akzeptiert `action: "restore"` von MCP-/REST-Aufrufern
>   nicht mehr (verwenden Sie `bhgbrain repair` und `bhgbrain backup restore <path>`,
>   oder setzen Sie `security.expose_admin_tools: true`). `backup create` und
>   `backup list` bleiben aufrufbar.
> - **Leseaktionen in eigene Read-only-Tools verschoben:** `collections` `list`,
>   `category` `list`/`get`, `revisions` `list`, `review` `list` und `relate` `list`
>   wurden aus diesen Schreib-Tools entfernt und heißen jetzt `collections_list`,
>   `category_get` (`name` für eine Kategorie, weggelassen für alle), `revisions_list`,
>   `review_list` und `relate_list`. Ein Aufruf einer entfernten Aktion liefert
>   `INVALID_INPUT` mit den verbleibenden Aktionen.
> - **Zutreffende Destructive-Hinweise:** `remember`, `import`, `review` und
>   `consolidate` deklarieren jetzt `destructiveHint: true` (siehe Regel unten).
>   Clients, die vor destruktiven Tools eine Bestätigung verlangen, fragen jetzt
>   auch vor `remember` und `import`.

**Titel und Annotationen:** Jedes Tool deklariert einen menschenlesbaren `title` und
MCP-Verhaltens-`annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint` und
`openWorldHint: false` — jedes Tool arbeitet auf dem lokalen Speicher, niemals auf
einer offenen externen Domäne). **Annotationsregel:** Ein Tool ist nur dann
`readOnlyHint: true`, wenn keine seiner Aktionen gespeicherte Daten ändert (`recall`,
`search`, `collections_list`, `category_get`, `revisions_list`, `review_list`,
`relate_list`; Read-only-Tools lassen `destructiveHint` und `idempotentHint` weg).
Ein Schreib-Tool ist `destructiveHint: true`, wenn eine seiner Aktionen gespeicherte
Inhalte löschen oder überschreiben kann, ohne dass sie über die eigenen Tools des
Servers wiederherstellbar sind (`remember`, `import`, `forget`, `collections`,
`category`, `backup`, `bootstrap`, `revisions`, `review`, `consolidate`) — so führen
`remember` und `import` die Schreib-Pipeline aus, die eine invalidierte oder
widersprochene Erinnerung unwiderruflich ohne Archivierung löscht, und
`review archive` / `consolidate merge` behalten nur einen Stub aus Zusammenfassung/Tags.
Schreib-Tools, deren Änderungen über die Server-Tools rückgängig gemacht oder erneut
angewendet werden können, sind `destructiveHint: false` (`tag`, `feedback`, `relate`,
`repair`).

**Server-Anweisungen:** Auf beiden Transportwegen (stdio und Streamable HTTP `/mcp`)
gibt der Server einen `instructions`-String im MCP-`server/discover`-Ergebnis für
`2026-07-28`-Clients und im MCP-`initialize`-Ergebnis für `2025`-Ära-Clients zurück
(1.272 Zeichen, Budget ≤ 1.500). Er erklärt dem Modell, was BHGBrain speichert,
vor Antworten auf Fragen zu früheren Sitzungen `recall` aufzurufen, `search` für
Stichwort-/Volltextsuche, einen bestimmten Modus oder archivierte Erinnerungen zu
bevorzugen, dauerhafte Fakten und Entscheidungen mit `remember` zu speichern (kein
Smalltalk oder Geheimnisse), dass ein korrigierendes `remember` eine frühere
Erinnerung ersetzen kann, und dass destruktive Aktionen die Anfrage des Benutzers
erfordern. Außerdem nennt er die **Namensraum-Standardwerte**: `remember`, `recall`,
`search`, `collections`, `collections_list`, `review_list` und `consolidate`
verwenden standardmäßig `global`; `bootstrap` und `import` verwenden `profile`
(übergeben Sie `namespace: "profile"` an `recall`/`search`, um deren Einträge zu
finden); `forget`, `tag`, `revisions`, `revisions_list`, `review`, `feedback`,
`relate` und `relate_list` suchen per `id` ohne Namensraum-Argument;
`category`, `category_get`, `backup` und `repair` sind nicht namensraum-gebunden.

**outputSchema:** Jedes Tool deklariert ein `outputSchema` mit Wurzeltyp
`type: "object"`, das die Form seines `structuredContent` beschreibt, sodass
MCP-Clients Ergebnisse validieren und typisieren können, statt nur den Text-Block
als JSON zu parsen. Tools mit einer einzigen Ergebnisform verwenden ein einfaches
Objektschema; Tools, deren Ergebnis je nach Aktion, Modus oder Option variiert
(`collections`, `category`, `category_get`, `backup`, `bootstrap`, `import`,
`review`, `relate`, `repair`, `consolidate`), verwenden `anyOf` mit einem benannten
Zweig pro Form (niemals `oneOf`, weil sich Formen wie `collections`-`create` und
`delete` überschneiden). Jeder Zweig lässt `additionalProperties` offen. Ein
SDK-Client-Konformitätstest ruft jedes Tool für jede distincte Ergebnisform auf,
und die serialisierte `tools/list`-Nutzlast ist durch einen Größentest begrenzt.

---

### `remember` — Erinnerung speichern

Eine dauerhafte Tatsache, Entscheidung oder Präferenz für spätere Sitzungen mit automatischer Deduplizierung, Normalisierung, Einbettung und Stufenklassifizierung speichern. Für dauerhaftes Benutzer- oder Projektwissen, nicht für flüchtigen Smalltalk oder Geheimnisse; eine Korrektur kann eine frühere Erinnerung ersetzen. Standardmäßig Namensraum `global` und Sammlung `general`. Über MCP wird `{ "results": [{ "id", "summary", "type", "operation", "merged_with_id"?, "created_at" }] }` zurückgegeben.

**Eingabe:**

| Parameter | Typ | Erforderlich | Standard | Beschreibung |
|---|---|---|---|---|
| `content` | `string` | **Ja** | — | Der zu speichernde Inhalt. Max. 100.000 Zeichen. Steuerzeichen werden entfernt. Inhalte, die Geheimnismuster enthalten, werden abgelehnt. |
| `namespace` | `string` | Nein | `"global"` | Namensraum-Scope. Muster: `^[a-zA-Z0-9/-]{1,200}$` |
| `collection` | `string` | Nein | `"general"` | Sammlung innerhalb des Namensraums. Max. 100 Zeichen. |
| `type` | `"episodic" \| "semantic" \| "procedural"` | Nein | `"semantic"` | Speichertyp. Beeinflusst die Standard-Stufenzuweisung. |
| `tags` | `string[]` | Nein | `[]` | Tags für Filterung und Klassifizierung. Max. 20 Tags, jeder max. 100 Zeichen. Muster: `^[a-zA-Z0-9-]+$`. Die gespeicherte Erinnerung kann zusätzliche automatisch abgeleitete Tags enthalten — siehe [Automatisches Taggen](#automatisches-taggen). |
| `category` | `string` | Nein | — | An einen Kategorie-Slot binden (impliziert T0-Stufe). Max. 100 Zeichen. |
| `importance` | `number (0–1)` | Nein | `0.5` | Wichtigkeitsbewertung. Höhere Werte werden bei der Stale-Bereinigung priorisiert. |
| `source` | `"cli" \| "api" \| "agent" \| "import"` | Nein | `"cli"` | Quelle der Erinnerung. Beeinflusst die Standard-Stufe (z. B. agent+procedural → T1). |
| `retention_tier` | `"T0" \| "T1" \| "T2" \| "T3"` | Nein | automatisch zugewiesen | Explizite Stufenüberschreibung. Hat Vorrang vor allen Heuristiken. |
| `pinned` | `boolean` | Nein | `false` bei ADD; bei UPDATE beibehalten | Pinnt diese Erinnerung, sodass sie immer in `memory://inject`-Payloads enthalten ist, begrenzt durch `defaults.pin_limit_per_namespace` (Standard 20). Bei einem Dedup-`UPDATE` bleibt der bestehende Pin-Status der Erinnerung erhalten, wenn `pinned` weggelassen wird — zum Ändern explizit angeben. Wird beim Neu-Pinnen die Obergrenze pro Namespace überschritten, wird `INVALID_INPUT` zurückgegeben. |
| `origin` | `object` | Nein | `null` | Vom Aufrufer angegebene Inhaltsherkunft: `{ session_id?, tool?, repo?, branch? }`, alle Felder optionale Freitext-Strings (max. 200/100/200/200 Zeichen). Unbekannte Schlüssel werden abgelehnt. Zu unterscheiden vom vektor-bezogenen Feld `embedding_model` — siehe [Inhaltsherkunft](#inhaltsherkunft). Bei einem Dedup-`UPDATE` bleibt die bestehende Herkunft erhalten, wenn `origin` weggelassen wird; wird es angegeben, ersetzt es die vorherige. |
| `confidence` | `number (0–1)` | Nein | pro `source` (siehe unten) | Wie sehr dem Inhalt dieser Erinnerung vertraut werden soll. Standardwert aus `pipeline.default_confidence[source]` (Konfiguration, Standard `cli: 1.0, api: 1.0, agent: 0.7, import: 0.5`), wenn weggelassen. Bei einem Dedup-`UPDATE` ist der zusammengeführte Wert `max(bestehend, neu)` — eine erneute Bestätigung senkt das Vertrauen nie. Siehe [Inhaltsherkunft](#inhaltsherkunft). |

**Lange Inhalte werden abgelehnt, nicht stillschweigend zu einem „Mush-Vektor" verarbeitet:** Inhalte, die länger sind als `pipeline.long_content_threshold_chars` (Konfiguration, Standard `8.000` Zeichen ≈ 1–2 Seiten), werden mit einem `INVALID_INPUT`-Fehler abgelehnt, der die Zeichenanzahl, den Schwellenwert und die Lösung nennt: Verwenden Sie stattdessen das `import`-Tool mit `format: "freeform"`, oder teilen Sie den Inhalt in mehrere `remember`-Aufrufe auf. Dies ist beabsichtigt: Die Einbettung mehrerer tausend Wörter als einzelner Vektor erzeugt einen minderwertigen „Mush-Vektor", der viele unterschiedliche Anfragen schwach statt einer Anfrage präzise trifft. Die Obergrenze von 100.000 Zeichen aus der Tabelle oben gilt weiterhin als absolutes Maximum, aber `long_content_threshold_chars` ist die Grenze, auf die Aufrufer zuerst stoßen.

**Ausgabe:**

```json
{
  "id": "3f4a1b2c-...",
  "summary": "Our auth service uses JWT with 1h expiry",
  "type": "semantic",
  "operation": "ADD",
  "created_at": "2026-03-15T12:00:00Z"
}
```

> **Hinweis zum MCP-Umschlag (seit v1.17.0):** Das oben (und im
> Multi-Kandidaten-Beispiel unten) gezeigte Objekt/Array ist das, was
> `handleRemember` intern zurückgibt, und genau das, was `POST /tool/:name` (REST)
> weiterhin zurückgibt. Über den **MCP-Transport** (stdio und Streamable-HTTP
> `/mcp`) normalisiert die `CallTool`-Antwort ein erfolgreiches Ergebnis auf
> `{ "results": [...] }` — ein einelementiges Array für einen einzelnen Kandidaten,
> mehrere Elemente bei einer Aufteilung durch Multi-Kandidaten-Extraktion — sowohl in
> `structuredContent` als auch im JSON-Text-Block, sodass ein einziges `outputSchema`
> beide Fälle beschreiben kann. Ein spröder MCP-seitiger Parser, der das nackte Objekt
> erwartet, muss angepasst werden, um `results[0]` zu lesen (oder über `results` zu
> iterieren); REST-Clients sind nicht betroffen.

`operation` ist eines von:
- `ADD` — neue Erinnerung erstellt
- `UPDATE` — vorhandene ähnliche Erinnerung aktualisiert (Inhalt zusammengeführt; bei nicht-T0-Erinnerungen wird der vorherige Inhalt nicht als Revision aufbewahrt)
- `DELETE` — eine vorhandene Erinnerung, die der neue Inhalt invalidiert oder ihr widerspricht, wurde unwiderruflich gelöscht (nicht archiviert) und durch die neue ersetzt
- `NOOP` — exaktes oder nahezu exaktes Duplikat; vorhandene Erinnerung zurückgegeben

Bei `UPDATE`- und `DELETE`-Operationen enthält `merged_with_id` die ID der aktualisierten oder ersetzten Erinnerung. Da ein `remember`-Aufruf eine vorhandene Erinnerung unwiderruflich löschen kann, ist `remember` mit `destructiveHint: true` annotiert.

**Multi-Kandidaten-Extraktion:** Wenn `pipeline.extraction_enabled` auf `true` steht
(Standard `false`) und der Inhalt mindestens `pipeline.extraction_min_chars` lang ist,
kann `remember` mehrfaktigen Inhalt per LLM-Aufruf in mehrere atomare
Kandidaten-Erinnerungen aufteilen, die jeweils unabhängig dedupliziert/klassifiziert
werden. In diesem Fall gibt das Tool ein **JSON-Array** derselben pro-Kandidat-Objekte
wie oben zurück — einen Eintrag pro Kandidat — statt eines einzelnen Objekts:

```json
[
  {
    "id": "3f4a1b2c-...",
    "summary": "Alice owns the infra repo",
    "type": "semantic",
    "operation": "ADD",
    "created_at": "2026-03-15T12:00:00Z"
  },
  {
    "id": "9c7d2e5f-...",
    "summary": "Deploys go through GitHub Actions",
    "type": "semantic",
    "operation": "ADD",
    "created_at": "2026-03-15T12:00:00Z"
  }
]
```

Jede Art von Extraktionsfehler (Netzwerkfehler, Timeout, fehlerhafte/leere Antwort)
fällt transparent auf die heutige Einzelobjekt-Antwort zurück — Extraktion blockiert
oder verhindert niemals einen `remember`-Aufruf. Aufrufer, die annehmen, dass
`remember` immer ein einzelnes Objekt zurückgibt, müssen aktualisiert werden, um
zwischen Array und Objekt zu unterscheiden, bevor `extraction_enabled` aktiviert wird.

**Beispiele:**

```json
// Architekturentscheidung speichern (T0)
{
  "content": "Authentication uses JWT tokens signed with RS256. Public keys are rotated every 90 days and published at /.well-known/jwks.json",
  "type": "semantic",
  "tags": ["auth", "jwt", "architecture"],
  "importance": 0.9,
  "retention_tier": "T0"
}

// Besprechungsergebnis speichern (T2, automatisch zugewiesen)
{
  "content": "Sprint 14 retrospective: team agreed to add integration tests before merging new endpoints",
  "type": "episodic",
  "tags": ["sprint", "retrospective"],
  "source": "agent"
}

// Runbook speichern (T1 über prozeduralen Typ)
{
  "content": "## Deployment Runbook\n1. Run `npm run build`\n2. Push to staging\n3. Run smoke tests\n4. Tag release\n5. Deploy to prod",
  "type": "procedural",
  "tags": ["deployment", "runbook"],
  "source": "import",
  "importance": 0.8
}
```

---

### `recall` — Semantischer Recall

Aktive Erinnerungen per semantischer (Vektor-)Ähnlichkeit zu einer natürlichsprachlichen Anfrage abrufen, optional gefiltert nach Sammlung, Typ, Tags, Zeitraum oder Ein-Hop-Verknüpfungen. Bevorzugen Sie `recall` vor Antworten auf Fragen, die von früheren Sitzungen abhängen; verwenden Sie stattdessen [`search`](#search--multi-modus-suche), wenn Sie Stichwörter, Volltext-/Hybrid-Modi oder archivierte Erinnerungen benötigen. Standardmäßig Namensraum `global`. Gibt `{ "results": [...], "truncated" }` zurück.

**Eingabe:**

| Parameter | Typ | Erforderlich | Standard | Beschreibung |
|---|---|---|---|---|
| `query` | `string` | **Ja** | — | Recall-Abfrage. Max. 500 Zeichen. |
| `namespace` | `string` | Nein | `"global"` | Zu durchsuchender Namensraum. |
| `collection` | `string` | Nein | — | Auf eine bestimmte Sammlung beschränken. Weglassen, um die Standard-Sammlung zu durchsuchen. |
| `type` | `"episodic" \| "semantic" \| "procedural"` | Nein | — | Ergebnisse auf einen bestimmten Speichertyp filtern. In den Speicher hinuntergereicht, sodass `limit` passende Erinnerungen zählt. |
| `tags` | `string[]` | Nein | — | Auf Erinnerungen mit mindestens einem übereinstimmenden Tag filtern (beliebige Übereinstimmung). In den Speicher hinuntergereicht, sodass `limit` passende Erinnerungen zählt. Trifft gleichermaßen auf aufruferseitige und automatisch abgeleitete Tags zu — siehe [Automatisches Taggen](#automatisches-taggen). |
| `limit` | `integer (1–20)` | Nein | `5` | Maximale Anzahl der Ergebnisse. |
| `min_score` | `number (0–1)` | Nein | `0.6` | Mindestkosinus-Ähnlichkeitsscore, angewendet auf `semantic_score` (nicht auf den fusionierten/angepassten `score`). Ergebnisse unter diesem Schwellenwert werden ausgeschlossen. |
| `after` | `string (ISO-8601-Datumszeit)` | Nein | - | Nur Erinnerungen mit `created_at >= after` (einschließlich). Filtert nach Erstellungszeitpunkt, nicht nach `updated_at`. Wird in den Speicher hinuntergereicht, sodass `limit` passende Erinnerungen zählt. |
| `before` | `string (ISO-8601-Datumszeit)` | Nein | - | Nur Erinnerungen mit `created_at <= before` (einschließlich). Filtert nach Erstellungszeitpunkt, nicht nach `updated_at`. Wird in den Speicher hinuntergereicht, sodass `limit` passende Erinnerungen zählt. |
| `follow_links` | `boolean` | Nein | `false` | Gibt zusätzlich die Ein-Hop-Nachbarn jedes Ergebnisses zurück (Kanten, die über das `relate`-Tool erstellt wurden, beide Richtungen, alle Relationen). Angehängte Einträge sind mit `linked_from`/`link_relation`/`link_direction` markiert, damit ein Client einen erweiterten Nachbarn von einem direkt relevanten Treffer unterscheiden kann; siehe `relate` unten. |

**Ausgabe:**

```json
{
  "results": [
    {
      "id": "3f4a1b2c-...",
      "content": "Authentication uses JWT tokens signed with RS256...",
      "summary": "Authentication uses JWT tokens signed with RS256",
      "type": "semantic",
      "tags": ["auth", "jwt", "architecture"],
      "score": 0.87,
      "semantic_score": 0.87,
      "retention_tier": "T0",
      "expires_at": null,
      "expiring_soon": false,
      "created_at": "2026-01-01T00:00:00Z",
      "last_accessed": "2026-03-15T12:00:00Z",
      "origin": { "session_id": "sess-abc123", "tool": "claude-code", "repo": "BHGBrain", "branch": "main" },
      "confidence": 1.0
    }
  ],
  "truncated": false
}
```

Jedes Ergebnis enthält außerdem `origin`/`confidence` (siehe [Inhaltsherkunft](#inhaltsherkunft)
unter `remember`) — `origin` ist `null`, wenn die Erinnerung ohne Herkunftsangabe
gespeichert wurde; `confidence` verwendet den Quellen-Standardwert, wenn der Aufrufer
ihn weggelassen hat.

Mit `follow_links: true` werden die Ein-Hop-Nachbarn jedes Basisergebnisses nach den
Basisergebnissen angehängt (ohne die Anzahl der von `limit` erlaubten Basisergebnisse
zu verringern), dedupliziert gegen die Basismenge und untereinander, und insgesamt auf
`limit` angehängte Einträge begrenzt. Angehängte Einträge tragen `score: 0` (ein
Platzhalter, kein Relevanzscore — dieselbe Konvention wie bei `include_archived` von
`search`) sowie `linked_from` (die ID des Basisergebnisses), `link_relation` und
`link_direction` (`"outgoing"`, wenn das Basisergebnis die Quelle der Kante ist,
`"incoming"`, wenn es das Ziel ist). Ein bereits archivierter Nachbar wird übersprungen.

`results` wird innerhalb von `defaults.max_response_chars` (Standard `50000`)
zusammengestellt: umfangreiche Ergebnisse (lange `content`-Felder, ein hohes `limit`)
werden nacheinander bis zu diesem Zeichenbudget aufgenommen, und `truncated: true`
kennzeichnet eine Antwort, bei der nachfolgende Ergebnisse weggelassen werden mussten,
um innerhalb des Budgets zu bleiben — `results.length` kann dann kleiner als `limit`
sein, obwohl mehr Treffer existierten. Dies unterscheidet sich von der
`min_score`/Filter-Einschränkung, die `recall` nicht von einer tatsächlich kleinen
Ergebnismenge unterscheiden kann; ein Aufrufer, der trotz eines großen Budgets jeden
Treffer benötigt, sollte stattdessen die Abfrage eingrenzen oder `limit` senken.

---

### `forget` — Erinnerung löschen

Eine bestimmte Erinnerung und ihren Vektor dauerhaft per UUID löschen, ohne Archivierung, mit Audit-Protokolleintrag. Nur verwenden, wenn der Benutzer das Entfernen einer bestimmten Erinnerung verlangt; zum Entfernen einer ganzen Sammlung `collections` mit `action: "delete"` verwenden. Findet die Erinnerung namensraumübergreifend per ID (kein `namespace`-Argument). Gibt `{ "deleted", "id" }` zurück.

**Eingabe:**

| Parameter | Typ | Erforderlich | Beschreibung |
|---|---|---|---|
| `id` | `string (UUID)` | **Ja** | Die zu löschende Erinnerungs-ID. |

**Ausgabe:**

```json
{
  "deleted": true,
  "id": "3f4a1b2c-..."
}
```

Gibt `NOT_FOUND`-Fehler zurück, wenn die ID nicht existiert oder bereits archiviert ist.

---

### `search` — Multi-Modus-Suche

Erinnerungen im `semantic`-, `fulltext`- (Stichwort/BM25) oder `hybrid`-Modus (Standard) durchsuchen, optional mit `include_archived: true`, um archivierte Zusammenfassungstreffer anzuhängen. Bevorzugen Sie `search` für exakte Begriffe, einen gewählten Modus oder archivierte Erinnerungen; verwenden Sie stattdessen [`recall`](#recall--semantischer-recall) für semantische Suche mit Typ-/Tag-Filtern oder verknüpften Nachbarn. Standardmäßig Namensraum `global`. Gibt `{ "results": [...], "degraded", "truncated" }` zurück.

**Eingabe:**

| Parameter | Typ | Erforderlich | Standard | Beschreibung |
|---|---|---|---|---|
| `query` | `string` | **Ja** | — | Suchabfrage. Max. 500 Zeichen. |
| `namespace` | `string` | Nein | `"global"` | Zu durchsuchender Namensraum. |
| `collection` | `string` | Nein | — | Auf eine bestimmte Sammlung beschränken. |
| `mode` | `"semantic" \| "fulltext" \| "hybrid"` | Nein | `"hybrid"` | Suchalgorithmus. |
| `limit` | `integer (1–50)` | Nein | `10` | Maximale Anzahl der Ergebnisse. |
| `include_archived` | `boolean` | Nein | `false` | Durchsucht zusätzlich archivierte Erinnerungen (siehe [Verfall, Bereinigung und Archivierung](#verfall-bereinigung-und-archivierung)) per Zusammenfassungs-/Tag-Begriffsabgleich: Jeder durch Leerzeichen getrennte Suchbegriff muss auf die gespeicherte Zusammenfassung oder die Tags passen (Groß-/Kleinschreibung-unabhängiger Teilstring pro Begriff); eine Suchanfrage ohne Begriffe liefert keine Treffer. Treffer werden nach den aktiven Ergebnissen angehängt, mit `archived: true` markiert und reduzieren nie, wie viele aktive Ergebnisse `limit` zulässt. Archivtreffer werden nicht als Zugriff protokolliert. |
| `after` | `string (ISO-8601-Datumszeit)` | Nein | - | Nur Erinnerungen mit `created_at >= after` (einschließlich). Filtert nach Erstellungszeitpunkt, nicht nach `updated_at`. Wird in den Vektor-/Volltextspeicher hinuntergereicht — der erste hinuntergereichte Filter von `search`. |
| `before` | `string (ISO-8601-Datumszeit)` | Nein | - | Nur Erinnerungen mit `created_at <= before` (einschließlich). Filtert nach Erstellungszeitpunkt, nicht nach `updated_at`. Wird in den Vektor-/Volltextspeicher hinuntergereicht. |

**Ausgabe:** Gleiche Struktur wie `recall` — `{ "results": [...], "truncated": false }` — aber ohne den `min_score`-Filter, mit Unterstützung von bis zu 50 Ergebnissen und einem zusätzlichen `degraded`-Feld (`true`, wenn der Hybrid-Modus auf reine Volltextsuche zurückgefallen ist). Archivtreffer (bei `include_archived: true`) tragen `archived: true`, verwenden die gespeicherte Zusammenfassung als `content` und haben keinen aussagekräftigen `score` (es sind Metadaten-Texttreffer, keine gerankten Ergebnisse). `results` unterliegt demselben `defaults.max_response_chars`-Budget und derselben `truncated`-Semantik, die oben unter `recall` beschrieben ist.

---

### `tag` — Tags verwalten

Tags an einer vorhandenen Erinnerung hinzufügen oder entfernen oder sie für `memory://inject` pinnen/entpinnen, ohne Inhalt oder Einbettung zu ändern. Dient zur Organisation und Kuratierung nach dem Speichern; Änderungen sind umkehrbar (`destructiveHint: false`). Findet die Erinnerung namensraumübergreifend per ID. Gibt `{ "id", "tags" }` mit der aktualisierten Tag-Liste zurück.

**Eingabe:**

| Parameter | Typ | Erforderlich | Standard | Beschreibung |
|---|---|---|---|---|
| `id` | `string (UUID)` | **Ja** | — | Zu tagende Erinnerung. |
| `add` | `string[]` | Nein | `[]` | Hinzuzufügende Tags. Max. 20 Tags insgesamt nach der Zusammenführung. |
| `remove` | `string[]` | Nein | `[]` | Zu entfernende Tags. |
| `pinned` | `boolean` | Nein | unverändert | Pinnt (`true`) oder entpinnt (`false`) diese Erinnerung, unabhängig von Tags — ein dedizierter Umschalter fürs Inject-Pinning, der keine erneute Übermittlung des Inhalts erfordert. Weglassen, um den Pin-Status unverändert zu lassen. Wird eine noch nicht angepinnte Erinnerung angepinnt, während der Namespace bereits an der Obergrenze `defaults.pin_limit_per_namespace` liegt, wird `INVALID_INPUT` zurückgegeben. |

**Ausgabe:**

```json
{
  "id": "3f4a1b2c-...",
  "tags": ["auth", "architecture", "jwt"]
}
```

Gibt `INVALID_INPUT` zurück, wenn das Hinzufügen von Tags das Limit von 20 Tags überschreiten würde, oder wenn das Pinnen `defaults.pin_limit_per_namespace` überschreiten würde.

---

### `collections` — Sammlungen verwalten

Verwaltet Sammlungen in einem Namensraum (Standard: `global`). `action: "create"` registriert eine Sammlung für `remember` oder `import`; `action: "delete"` entfernt eine Sammlung (mit `force: true` werden auch alle darin enthaltenen Erinnerungen dauerhaft gelöscht). Gibt `{ "ok", "namespace", "name" }` bei `create` zurück, bei `delete` zusätzlich `deleted_memory_count`. Zum Auflisten von Sammlungen und Anzahlen verwenden Sie [`collections_list`](#collections_list--sammlungen-auflisten).

**Eingabe:**

| Parameter | Typ | Erforderlich | Standard | Beschreibung |
|---|---|---|---|---|
| `action` | `"create" \| "delete"` | **Ja** | — | Auszuführende Aktion. |
| `namespace` | `string` | Nein | `"global"` | Namensraum-Kontext. |
| `name` | `string` | Erforderlich für `create`/`delete` | — | Sammlungsname. Max. 100 Zeichen. |
| `force` | `boolean` | Nein | `false` | Erforderlich, um eine nicht leere Sammlung zu löschen (löscht alle Erinnerungen). |

**`create`-Ausgabe:**
```json
{ "ok": true, "namespace": "global", "name": "architecture" }
```

**`delete`-Ausgabe:**
```json
{ "ok": true, "namespace": "global", "name": "architecture", "deleted_memory_count": 10 }
```

**Wichtig:** Das Löschen einer nicht leeren Sammlung ohne `force: true` gibt einen `CONFLICT`-Fehler zurück:
```json
{
  "error": {
    "code": "CONFLICT",
    "message": "Collection \"architecture\" is not empty (10 memories). Retry with force=true to delete all collection data.",
    "retryable": false
  }
}
```

---

### `collections_list` — Sammlungen auflisten

Read-only (`readOnlyHint: true`). Listet Sammlungen in einem Namensraum (Standard: `global`)
mit ihrer Anzahl aktiver Erinnerungen auf. Nützlich vor dem Erstellen einer Sammlung oder
beim Wählen eines `collection`-Filters für `remember`, `recall` oder `search`. Gibt
`{ "collections": [{ "name", "count" }], "truncated" }` zurück.

**Eingabe:**

| Parameter | Typ | Erforderlich | Standard | Beschreibung |
|---|---|---|---|---|
| `namespace` | `string` | Nein | `"global"` | Namensraum-Bereich. |

**Ausgabe:**
```json
{
  "collections": [
    { "name": "general", "count": 42 },
    { "name": "architecture", "count": 10 }
  ],
  "truncated": false
}
```

Das Ergebnis wird innerhalb von `defaults.max_response_chars` zusammengestellt,
genauso wie die `results` von `recall`; `truncated: true` markiert eine Antwort, bei
der bei einem Namensraum mit ungewöhnlich vielen Sammlungen nachfolgende Einträge
weggelassen werden mussten.

---

### `category` — Richtlinienkategorien verwalten

Persistente Richtlinienkategorien setzen oder löschen – immer verfügbare Kontextblöcke,
die jedem `memory://inject`-Payload vorangestellt werden. Zum Lesen einer Kategorie oder
zum Auflisten aller Kategorien verwenden Sie das Read-only-Tool
[`category_get`](#category_get--richtlinienkategorien-lesen).

**Eingabe:**

| Parameter | Typ | Erforderlich | Beschreibung |
|---|---|---|---|
| `action` | `"set" \| "delete"` | **Ja** | Auszuführende Aktion. |
| `name` | `string` | **Ja** | Kategoriename. Max. 100 Zeichen. |
| `slot` | `"company-values" \| "architecture" \| "coding-requirements" \| "custom"` | Nein (Standard `"custom"` bei `set`) | Kategorie-Slot-Typ. |
| `content` | `string` | Erforderlich für `set` | Kategorieninhalt. Max. 100.000 Zeichen. |

**`set`-Ausgabe:** Gibt den vollständigen Kategoriedatensatz zurück (gleich wie `category_get` mit `name`). Überschreibt vorhandenen Inhalt direkt ohne Sicherung des vorherigen Inhalts.

**`delete`-Ausgabe:**
```json
{ "ok": true, "name": "coding-standards" }
```

---

### `category_get` — Richtlinienkategorien lesen

Read-only (`readOnlyHint: true`). Liest den vollständigen Inhalt einer Kategorie, wenn
`name` angegeben ist, oder listet alle Kategorien mit 200-Zeichen-Vorschauen auf, wenn
`name` weggelassen wird. Prüfen Sie damit bestehende Regeln, bevor Sie sie mit `category`
anwenden oder aktualisieren.

**Eingabe:**

| Parameter | Typ | Erforderlich | Standard | Beschreibung |
|---|---|---|---|---|
| `name` | `string` | Nein | — | Zu lesender Kategoriename. Weglassen, um alle Kategorien aufzulisten. |

**Ausgabe (mit `name`):**
```json
{
  "name": "coding-standards",
  "slot": "coding-requirements",
  "content": "## Coding Standards\n\n- Use TypeScript strict mode\n...",
  "revision": 3,
  "updated_at": "2026-03-01T10:00:00Z"
}
```

**Ausgabe (ohne `name`):**
```json
{
  "categories": [
    {
      "name": "coding-standards",
      "slot": "coding-requirements",
      "preview": "## Coding Standards\n\n- Use TypeScript strict mode...",
      "revision": 3,
      "updated_at": "2026-03-01T10:00:00Z"
    }
  ]
}
```

---

### `backup` — Sicherung und Wiederherstellung

Speichersicherungen erstellen, auflisten oder wiederherstellen. Mit dem Standardwert
`security.expose_admin_tools: false` können MCP- und REST-Aufrufer nur `create` und
`list` verwenden; `restore` ist nur über die CLI verfügbar
(`bhgbrain backup restore <path>`), sofern `security.expose_admin_tools: true` nicht
gesetzt ist (siehe [Freigabe von Operator-Tools](#freigabe-von-operator-tools)).

**Eingabe:**

| Parameter | Typ | Erforderlich | Beschreibung |
|---|---|---|---|
| `action` | `"create" \| "list" \| "restore"` (`"create" \| "list"`, wenn Operator-Tools deaktiviert sind) | **Ja** | Auszuführende Aktion. |
| `path` | `string` | Erforderlich für `restore` | Wiederherzustellende Sicherungsdatei: ein Dateiname aus `backup list` oder deren vollständiger Pfad. Muss für MCP- und REST-Aufrufer innerhalb des Sicherungsverzeichnisses des Servers (`<data_dir>/backups`) liegen; die CLI (`bhgbrain backup restore <path>`) akzeptiert jeden lesbaren Pfad. |

Für MCP- und REST-Aufrufer akzeptiert `restore` nur eine reguläre Datei innerhalb von
`<data_dir>/backups` (ein bloßer Dateiname oder vollständiger Pfad); Pfade außerhalb
(über `..` oder einen symbolischen Link) oder nicht reguläre Dateien werden vor dem
Öffnen mit `INVALID_INPUT` abgelehnt, mit derselben Meldung, unabhängig davon, ob ein
externer Pfad existiert. Die CLI unterliegt keiner Pfadbeschränkung.

**`create`-Ausgabe:**
```json
{
  "path": "/home/user/.bhgbrain/backups/2026-03-15T12-00-00-000Z.bhgb",
  "size_bytes": 2048576,
  "memory_count": 1234,
  "created_at": "2026-03-15T12:00:00Z",
  "missing": false
}
```
Die Aufbewahrung von Sicherungsdateien (`backup.retention.max_count`/`max_age_days`) läuft automatisch nach jeder erfolgreichen `create` — siehe [Sicherung erstellen](#sicherung-erstellen).

**`list`-Ausgabe:**
```json
{
  "backups": [
    {
      "path": "...",
      "size_bytes": 2048576,
      "memory_count": 1234,
      "created_at": "2026-03-15T12:00:00Z",
      "missing": false
    }
  ]
}
```
`missing: true` markiert eine Sicherung, deren Metadaten-Zeile keine entsprechende Datei mehr auf der Festplatte hat, statt sie als wiederherstellbar darzustellen.

**`restore`-Ausgabe:**
```json
{
  "memory_count": 1234,
  "metadata_activated": true,
  "vector_reconciliation": {
    "status": "degraded",
    "state": "reconciling",
    "unsynced_vectors": 42,
    "message": "Restore activated SQLite metadata; vector reconciliation for the drifted subset is continuing in the background."
  }
}
```
`vector_reconciliation.state` ist `"reconciled"`, wenn kein Vektor tatsächlich abgewichen ist, kein vektor-only Überschuss unbereinigt verbleibt, nichts erneut eingebettet werden muss und keine veralteten `vector_synced`-Flags mehr vorliegen (siehe oben); `"reconciling"`, während eine begrenzte Hintergrundaufgabe die abweichende/fehlende Teilmenge erneut einbettet oder unbereinigter Überschuss als wiederholbare Arbeit verbleibt; `"pending"`, wenn die Drift-/Überschuss-Erkennung selbst nicht abgeschlossen werden konnte. Siehe [Aus Sicherung wiederherstellen](#aus-sicherung-wiederherstellen).

---

### `bootstrap` — Interaktives Onboarding

Führt ein zustandsbehaftetes 10-Abschnitte-Onboarding-Interview durch, das Profil-Erinnerungen speichert (Namensraum-Standard: `profile` — übergeben Sie `namespace: "profile"` an `recall` oder `search`, um gespeicherte Antworten zu lesen). Unterstützt Pause/Fortsetzung über Sitzungen hinweg. `start`/`submit` geben den aktuellen/nächsten Abschnitt mit Fragen und Fortschritt (oder einer Abschlusszusammenfassung) zurück, `status` gibt `{ "exists", ... }`-Fortschritt zurück (mit nullablem `last_updated`), und `reset` gibt `{ "section", "message", "memories_removed" }` zurück.

**Eingabe:**

| Parameter | Typ | Erforderlich | Standard | Beschreibung |
|---|---|---|---|---|
| `action` | `"start" \| "submit" \| "status" \| "reset"` | **Ja** | - | Die auszuführende Aktion. |
| `section` | `integer (1-10)` | Für submit/reset | - | Abschnittsnummer, für die Antworten eingereicht oder zurückgesetzt werden. |
| `answers` | `string` | Für submit | - | Ihre Antworten für den Abschnitt. Maximal 500.000 Zeichen. |
| `namespace` | `string` | Nein | `"profile"` | Namensraum-Geltungsbereich. |
| `confirm` | `string` | Für reset | - | Muss exakt `"RESET"` sein. Bei fehlendem oder falschem Wert bleibt der Speicher unverändert. |

**Aktionen:**

- **`start`** — Erstellt eine neue Sitzung oder setzt eine bestehende fort. Gibt Titel, Fragen und Anweisungen des ersten unvollständigen Abschnitts zurück.
- **`submit`** — Speichert Antworten als einzelne Erinnerungen für den angegebenen Abschnitt, markiert ihn als abgeschlossen und gibt den nächsten Abschnitt zurück.
- **`status`** — Gibt eine Fortschrittsübersicht zurück: welche Abschnitte abgeschlossen sind, Erinnerungsanzahl, letzte Aktualisierung.
- **`reset`** — **Destruktiv.** Löscht alle Erinnerungen eines Abschnitts dauerhaft und markiert ihn als ausstehend für eine erneute Erfassung. Erfordert `confirm: "RESET"`; ein fehlender oder falscher Wert wird abgelehnt und es wird nichts gelöscht.

**Ausgabe (start):**

```json
{
  "complete": false,
  "current_section": 1,
  "title": "Identity & Role",
  "questions": ["What is your full name...?", "..."],
  "instructions": "Answer the questions for Section 1: Identity & Role. Then call bootstrap with action: \"submit\", section: 1, and your answers.",
  "progress": { "complete": 0, "total": 10 }
}
```

**Hinweise:**
- Sitzungen werden in SQLite gespeichert — überstehen Client-Neustarts.
- Eine Sitzung pro Namensraum. Ein `start`-Aufruf auf eine bestehende Sitzung setzt diese fort.
- Das Einreichen für einen bereits abgeschlossenen Abschnitt gibt einen Fehler zurück; verwenden Sie zuerst `reset`.

---

### `import` — Massenimport von Profilen

Importiert ein 10-Abschnitte-`profile`- oder `freeform`-Dokument als einzelne Erinnerungen und teilt langen Text auf. Standardmäßig Namensraum `profile` (übergeben Sie `namespace: "profile"` an `recall` oder `search`, um sie zu finden). Gibt `{ "dry_run", "format", "memories_created", "duplicates_skipped", "collections", "sections_processed"?, "sections_ignored"?, "previews"? (Dry-Run), "failed"?, "failures"? }` zurück.

**Eingabe:**

| Parameter | Typ | Erforderlich | Standard | Beschreibung |
|---|---|---|---|---|
| `format` | `"profile" \| "freeform"` | **Ja** | - | `"profile"` für 10-Abschnitte-Bootstrap-Ausgabe, `"freeform"` für beliebiges Markdown. |
| `content` | `string` | **Ja** | - | Der zu importierende Dokumenttext. Maximal 500.000 Zeichen. |
| `namespace` | `string` | Nein | `"profile"` | Namensraum-Geltungsbereich. |
| `dry_run` | `boolean` | Nein | `false` | Bei `true` wird eine Vorschau dessen zurückgegeben, was gespeichert würde, ohne zu schreiben. |

**Ausgabe:**

```json
{
  "dry_run": false,
  "format": "profile",
  "memories_created": 24,
  "duplicates_skipped": 2,
  "collections": ["identity", "goals", "entities", "..."],
  "sections_processed": 10
}
```

**Hinweise:**
- `format: "profile"` erkennt `## N.`-Abschnittsüberschriften und ordnet jede der korrekten Collection, Stufe, Typ, Wichtigkeit und Tags zu.
- `format: "freeform"` teilt nach Überschriften und Absatzgrenzen mit Standard-Metadaten (Collection: `general`, Stufe: `T2`).
- Die Duplikaterkennung greift über die bestehende Schreibpipeline — identischer Inhalt ergibt `NOOP`, aber Inhalt, der eine vorhandene Erinnerung invalidiert, ihr widerspricht oder ihr sehr ähnlich ist, kann sie `DELETE`en oder `UPDATE`n (überschreiben), daher ist `import` mit `destructiveHint: true` annotiert (verwenden Sie `dry_run: true` für eine Vorschau).
- `dry_run: true` gibt Erinnerungsvorschauen ohne Schreibvorgänge zurück:

  ```json
  {
    "dry_run": true,
    "format": "profile",
    "memories_created": 1,
    "duplicates_skipped": 0,
    "collections": ["identity"],
    "sections_processed": 1,
    "sections_ignored": [11],
    "previews": [
      { "content_snippet": "My name is Ada Lovelace...", "collection": "identity", "type": "semantic", "retention_tier": "T0", "tags": ["identity", "role", "profile"], "section": 1 }
    ]
  }
  ```
- Überschriften, die außerhalb der 10 speicher-zugeordneten Abschnitte nummeriert sind (z. B. ein Dokument, das gegen eine ältere 12-Abschnitte-Vorlage geschrieben wurde), werden nicht stillschweigend verworfen — ihre Nummern werden in `sections_ignored` gemeldet, damit Sie wissen, dass Inhalt übersprungen wurde, statt ihn unbemerkt zu verlieren.
- Wenn [`remember`](#remember--erinnerung-speichern) Ihren Inhalt wegen Überschreitung von `pipeline.long_content_threshold_chars` abgelehnt hat, verwenden Sie stattdessen `import` mit `format: "freeform"` — es teilt das Dokument nach Überschriften-/Absatzgrenzen und bettet jeden Abschnitt einzeln ein, wodurch das Problem eines einzelnen Matsch-Vektors vermieden wird, vor dem der Schwellenwert von `remember` schützt.
- Ein geparster Abschnitt, der länger als `import.max_chunk_chars` (Standard `8000`) ist, wird deterministisch in Stücke dieser Zeichenzahl aufgeteilt, statt als ein überlanger Abschnitt eingebettet oder ganz abgelehnt zu werden — jedes Stück wird weiterhin zu einem eigenen Erinnerungskandidaten.
- Überschreitet die resultierende Abschnittsanzahl (nach eventueller Aufteilung) `import.max_chunks` (Standard `500`), wird der gesamte Aufruf — Dry-Run oder nicht — mit `INVALID_INPUT` abgelehnt, das die beobachtete Anzahl und das konfigurierte Maximum nennt, bevor irgendein Aufruf des Embedding-Anbieters erfolgt.
- Einbettungen für die geparsten Abschnitte werden in Stapeln von `import.embedding_batch_size` (Standard `100`) beim Anbieter angefragt statt eine Anfrage pro Abschnitt, sodass ausgehende Anbieteraufrufe mit Abschnittsanzahl/Stapelgröße skalieren. Schlägt eine ganze Stapel-Einbettungsanfrage fehl, gehen diese Abschnitte nicht verloren — jeder fällt auf individuelles Einbetten über den normalen Schreibpfad zurück.
- Ein Abschnitt, dessen Schreibvorgang vollständig fehlschlägt (jeder Extraktionskandidat dafür abgelehnt), bricht den Rest des Imports nicht ab: Er wird in einem `failed`-Feld gezählt und in einem `failures`-Array detailliert (`[{ "chunk_index": 4, "error": "..." }]`), beide nur vorhanden, wenn mindestens ein Abschnitt fehlgeschlagen ist.

---

### `revisions` — Revisionsverlauf zurücksetzen

Setzt den Inhalt einer Erinnerung auf eine vorherige Revision zurück. Die Namensraum-Sichtbarkeit wird wie bei `forget` und `tag` aufgelöst (die Erinnerung wird zuerst per ID nachgeschlagen). Nur T0-Erinnerungen sammeln Revisionen — siehe [T0-Revisionsverlauf](#t0-revisionsverlauf). Zum Lesen des Verlaufs verwenden Sie das Read-only-Tool [`revisions_list`](#revisions_list--revisionsverlauf-auflisten).

**Eingabe:**

| Parameter | Typ | Erforderlich | Standard | Beschreibung |
|---|---|---|---|---|
| `action` | `"revert"` | **Ja** | - | Auszuführende Operation. |
| `id` | `string (UUID)` | **Ja** | - | Die Erinnerungs-ID. |
| `revision` | `number` | **Ja** | - | Die Revisionsnummer, auf die zurückgesetzt werden soll. |

**Ausgabe:**

```json
{
  "id": "3f4a1b2c-...",
  "revision": 1,
  "content": "der wiederhergestellte Inhalt"
}
```

**Hinweise:**
- Der Revert stellt den Inhalt der Zielrevision über denselben Pfad wieder her, den auch der UPDATE-Deduplizierungspfad von `remember` nutzt: neue Prüfsumme, neu eingebetteter Vektor, erneutes Upsert in Qdrant. Der Inhalt vor dem Revert wird **nur bei T0-Erinnerungen** als neuer, anhängender Verlaufseintrag erhalten (`StorageManager.updateMemory` sichert vorherigen Inhalt nur für T0); das Zurücksetzen einer nicht-T0-Erinnerung (z. B. nach einer Herabstufung mit `bhgbrain tier set`) überschreibt den aktuellen Inhalt ohne Sicherung — daher ist `revisions` mit `destructiveHint: true` annotiert.
- Ein `REVISE`-Audit-Ereignis protokolliert die Quellrevisionsnummer, unterscheidbar vom generischen REVISE, das die Schreib-Pipeline bei gewöhnlichen T0-Inhaltsänderungen protokolliert.
- Der Revert benötigt den Embedding-Provider — ist dieser nicht verfügbar, schlägt der Revert mit `EMBEDDING_UNAVAILABLE` fehl und die Erinnerung bleibt vollständig unverändert (kein Teil-Schreibvorgang, keine Vektor-Desynchronisierung).
- Ein Revert auf eine nicht existierende Revisionsnummer liefert `NOT_FOUND`.

---

### `revisions_list` — Revisionsverlauf auflisten

Read-only (`readOnlyHint: true`). Listet den Revisionsverlauf einer Erinnerung, neueste zuerst, mit vollständigem historischem Inhalt pro Revision. Rufen Sie es vor `revisions` mit `action: "revert"` auf, um eine Revisionsnummer zu wählen. Gibt `{ "id", "revisions": [...], "truncated" }` zurück.

**Eingabe:**

| Parameter | Typ | Erforderlich | Standard | Beschreibung |
|---|---|---|---|---|
| `id` | `string (UUID)` | **Ja** | - | Die Erinnerungs-ID. |

**Ausgabe:**

```json
{
  "id": "3f4a1b2c-...",
  "revisions": [
    { "id": 2, "memory_id": "3f4a1b2c-...", "revision": 2, "content": "...", "updated_at": "2026-03-15T12:00:00.000Z", "updated_by": "client-a" },
    { "id": 1, "memory_id": "3f4a1b2c-...", "revision": 1, "content": "...", "updated_at": "2026-03-10T09:00:00.000Z", "updated_by": "client-a" }
  ],
  "truncated": false
}
```

Eine Erinnerung ohne Inhaltsänderungen liefert ein leeres `revisions`-Array, keinen Fehler.
Das Ergebnis wird innerhalb von `defaults.max_response_chars` zusammengestellt, genauso
wie die `results` von `recall` (siehe oben): Jede Revision trägt ihren vollständigen
historischen `content`, und `revisions_per_memory_max` kann unbegrenzt konfiguriert
sein, sodass eine Erinnerung mit langer Historie das Budget überschreiten kann —
`truncated: true` markiert dann eine Antwort, bei der nachfolgende (ältere) Revisionen
weggelassen wurden.

---

### `review` — Review-Warteschlange disponieren und Archiv wiederherstellen

Disponiert T1-Review-Warteschlangen-Erinnerungen (`keep`/`archive`) und stellt archivierte Einträge wieder her (`restore`). Zum Auflisten fälliger Erinnerungen verwenden Sie das Read-only-Tool [`review_list`](#review_list--review-warteschlange-auflisten). Die Inhaltsrevision wird hier bewusst nicht dupliziert — dafür den UPDATE-Pfad von `remember` verwenden.

**Eingabe:**

| Parameter | Typ | Erforderlich | Standard | Beschreibung |
|---|---|---|---|---|
| `action` | `"keep" \| "archive" \| "restore"` | **Ja** | - | Auszuführende Operation. |
| `id` | `string (UUID)` | **Ja** | - | Die Erinnerungs-ID. Bei `restore` die ursprüngliche Erinnerungs-ID, die im Archiv nachgeschlagen wird. |

**Ausgabe (`action: "keep"`):**

```json
{
  "id": "3f4a1b2c-...",
  "review_due": "2027-03-01T00:00:00.000Z",
  "expires_at": "2027-03-01T00:00:00.000Z"
}
```

Bestätigt, dass die Erinnerung weiterhin zutrifft: verlängert sowohl `review_due` als auch `expires_at` gemäß der Lebenszyklusrichtlinie der Stufe der Erinnerung (unter Wiederverwendung derselben Berechnung, die `remember` und zugriffsgesteuerte Promotion nutzen), unabhängig von `sliding_window_enabled` — eine explizite menschliche Bestätigung erhält die volle Verlängerung, selbst wenn die passive Gleitfenster-Erneuerung deaktiviert ist. Protokolliert ein `REVISE`-Audit-Ereignis, das eine Review-Bestätigung vermerkt. Liefert `NOT_FOUND`, falls die Erinnerung nicht existiert.

**Ausgabe (`action: "archive"`):**

```json
{ "id": "3f4a1b2c-...", "archived": true }
```

Leitet die Erinnerung über denselben Archivierungsübergang, den auch GC nutzt: ihr Vektor und ihre Kanten werden entfernt, nachdem `memory_archive` nur Zusammenfassung, Tags, Stufe und Zugriffsstatistiken aufbewahrt hat (der vollständige `content` wird **nicht** aufbewahrt), wird ihre Zeile aus `memories` gelöscht, und ein `ARCHIVE`-Audit-Ereignis wird protokolliert. Liefert `NOT_FOUND`, falls die ID nie existiert hat, und `CONFLICT`, falls sie bereits archiviert ist. Da der vollständige Inhalt über die Server-Tools nicht wiederherstellbar ist, ist `review` mit `destructiveHint: true` annotiert.

**Ausgabe (`action: "restore"`):**

```json
{
  "id": "9c2e5f10-...",
  "restored_from": "3f4a1b2c-...",
  "archive_id": 42,
  "restored": true
}
```

Erstellt eine aktive Erinnerung aus der gespeicherten Zusammenfassung und den Tags des Archiveintrags neu, auf der ursprünglichen Stufe — ein **Stub mit Herkunftsnachweis**, keine Wiederbelebung: der ursprüngliche Inhalt und Vektor wurden nie aufbewahrt, daher ist der Inhalt der wiederhergestellten Erinnerung ihre archivierte Zusammenfassung, versehen mit ihren ursprünglichen Tags plus einem `restored-from-archive`-Markierungs-Tag, und frisch eingebettet, damit sie an der Suche teilnimmt. Die Archivzeile wird beibehalten (nicht gelöscht), anders als beim CLI-Befehl `archive restore`. Protokolliert ein `RESTORE`-Audit-Ereignis, das den Archivursprung verknüpft. Liefert `NOT_FOUND`, falls für die angegebene ID kein Archiveintrag existiert.

---

### `review_list` — Review-Warteschlange auflisten

Read-only (`readOnlyHint: true`). Listet nicht archivierte T1-Erinnerungen auf, die in einem Namensraum (Standard: `global`) zur Überprüfung fällig sind, am längsten fällige zuerst, mit Cursor-Paginierung. Dient zum Finden von Erinnerungen zum `keep` oder `archive` mit `review`. Gibt `{ "items": [...], "cursor" }` zurück.

**Eingabe:**

| Parameter | Typ | Erforderlich | Standard | Beschreibung |
|---|---|---|---|---|
| `days` | `integer (0–3650)` | Nein | `0` | Vorlauffenster in Tagen über „jetzt fällig" hinaus. `0` liefert nur bereits fällige Erinnerungen. |
| `namespace` | `string` | Nein | `"global"` | Namensraum-Bereich. |
| `limit` | `integer (1–100)` | Nein | `20` | Seitengröße. |
| `cursor` | `string` | Nein | — | Paginierungs-Cursor eines vorherigen `review_list`-Aufrufs. |

**Ausgabe:**

```json
{
  "items": [
    {
      "id": "3f4a1b2c-...",
      "namespace": "global",
      "collection": "general",
      "summary": "Deployment-Runbook für den Payments-Service",
      "tags": ["deployment", "runbook"],
      "retention_tier": "T1",
      "review_due": "2026-03-01T00:00:00.000Z",
      "expires_at": "2026-03-01T00:00:00.000Z"
    }
  ],
  "cursor": "2026-03-01T00:00:00.000Z|3f4a1b2c-..."
}
```

Die Einträge sind nicht archivierte T1-Erinnerungen, deren `review_due` bei oder vor „jetzt + `days`" liegt, zurückgegeben mit dem am längsten fälligen zuerst. `cursor` ist `null`, sobald eine Seite weniger als `limit` Einträge liefert; für die nächste Seite als `cursor`-Eingabe zurückgeben.

---

### `feedback` — Nützlichkeit einer Erinnerung protokollieren

Protokolliert, ob eine zuvor von `recall` oder `search` zurückgegebene Erinnerung
tatsächlich nützlich war, als unveränderliches Ereignis in einer eigenen
`recall_feedback`-Tabelle, die mit der Erinnerung verknüpft ist. **Diese Version ist
rein additiv**: Sie hat keine Auswirkung auf Ranking, Lebenszyklus oder irgendein
Ergebnis von `recall`/`search`/`review` — es gibt keine Aggregation, keine
Lese-/Listenoberfläche, keine Kopplung an Ranking oder Lebenszyklus. Die Ereignisse
werden gesammelt, damit eine zukünftige Änderung die Gewichte von `search.ranking`,
Verfallsraten und Dedup-Schwellenwerte anhand von Evidenz statt anhand von durch
Inspektion gewählten Vorgaben anpassen kann.

**Eingabe:**

| Parameter | Typ | Erforderlich | Standard | Beschreibung |
|---|---|---|---|---|
| `id` | `string (UUID)` | **Ja** | - | Die Erinnerungs-ID aus einem vorherigen `recall`/`search`-Ergebnis. |
| `useful` | `boolean` | **Ja** | - | Ob das Ergebnis nützlich war. |
| `query` | `string (max. 500 Zeichen)` | Nein | - | Die Abfrage, die dieses Ergebnis erzeugt hat, für spätere Analysen übernommen. Wird nicht gegen einen vorherigen Aufruf geprüft. |
| `score` | `number (0–1)` | Nein | - | Der vom Aufrufer beobachtete Score für dieses Ergebnis, für spätere Analysen übernommen. |

**Ausgabe:**

```json
{
  "id": "3f4a1b2c-...",
  "useful": true,
  "recorded_at": "2026-03-01T00:00:00.000Z"
}
```

Schlägt die Erinnerung auf dieselbe Weise nach wie `tag`/`forget` (nur aktive Zeilen)
und liefert `NOT_FOUND`, falls sie nicht existiert — auch für eine ID, die nur im
Archiv existiert. `query`/`score` werden genau wie angegeben gespeichert — `null`, wenn
weggelassen, niemals ein erfundener Standardwert — und nicht gegen einen echten
vorherigen `recall`/`search`-Aufruf geprüft, dasselbe Vertrauensmodell, das `tag`/
`forget` bereits jeder von einem Aufrufer angegebenen `id` entgegenbringen. Mehrere
Feedback-Ereignisse für dieselbe Erinnerung werden jeweils als eigene Zeile
gespeichert; keines überschreibt ein früheres. Das Protokollieren von Feedback
verändert niemals die eigenen Felder der referenzierten Erinnerung (`access_count`,
`importance`, `retention_tier`, `review_due`, `updated_at` bleiben alle unverändert).

---

### `relate` — Erinnerungen mit typisierten Kanten verbinden

Verbindet Erinnerungen mit typisierten, gerichteten Kanten — einer allgemeinen,
vom Aufrufer autorisierten Beziehung neben dem automatischen `merged_from`-Ersetzungs
zeiger der Write-Pipeline (den `relate` unangetastet lässt). Fünf Relationen werden
unterstützt: `refines`, `contradicts`, `derived_from`, `about_same_entity`, `follows`.
Kanten sind gerichtet (`from_id` → `to_id`), aber `relate_list` und `follow_links` von
`recall` (siehe oben) durchlaufen beide Richtungen, sodass konzeptionell symmetrische
Relationen (`contradicts`, `about_same_entity`) sich in der Praxis symmetrisch
verhalten. Sowohl `add` als auch `remove` kann durch den jeweils anderen Aufruf
rückgängig gemacht werden, daher ist `relate` `destructiveHint: false`. Zum Auflisten
von Kanten verwenden Sie das Read-only-Tool
[`relate_list`](#relate_list--erinnerungskanten-auflisten).

**Eingabe:**

| Parameter | Typ | Erforderlich | Standard | Beschreibung |
|---|---|---|---|---|
| `action` | `"add" \| "remove"` | **Ja** | — | Die auszuführende Operation. |
| `from_id` | `string (UUID)` | **Ja** | — | Quell-Erinnerungs-ID. |
| `to_id` | `string (UUID)` | **Ja** | — | Ziel-Erinnerungs-ID. Muss sich von `from_id` unterscheiden. |
| `relation` | `"refines" \| "contradicts" \| "derived_from" \| "about_same_entity" \| "follows"` | **Ja** | — | Kantentyp. |

**Ausgabe (`action: "add"`):**

```json
{
  "id": 42,
  "namespace": "global",
  "from_id": "3f4a1b2c-...",
  "to_id": "9c2e5f10-...",
  "relation": "refines",
  "created_at": "2026-03-01T00:00:00.000Z",
  "created": true
}
```

Idempotent: Das erneute Hinzufügen einer bereits vorhandenen Kante (gleiche `from_id`,
`to_id` und `relation`) liefert die vorhandene Zeile mit `created: false` zurück, statt
einen Fehler auszulösen oder ein Duplikat zu erstellen. Liefert `NOT_FOUND`, falls eine
der beiden Erinnerungs-IDs nicht existiert, und `INVALID_INPUT`, falls `from_id === to_id`
oder die beiden Erinnerungen zu unterschiedlichen Namensräumen gehören
(Cross-Collection-Verknüpfungen innerhalb desselben Namensraums sind erlaubt).

**Ausgabe (`action: "remove"`):**

```json
{ "removed": true, "from_id": "3f4a1b2c-...", "to_id": "9c2e5f10-...", "relation": "refines" }
```

Löscht die benannte Kante (mit `add` neu erstellbar). Liefert `NOT_FOUND`, falls sie nicht existiert.

Das Löschen einer Erinnerung (über `forget` oder die `archive`-Aktion von `review`)
löscht kaskadierend jede Kante, die auf sie verwiesen hat, sodass `memory_links` nie
einen verwaisten Verweis auf eine fehlende Erinnerung enthält. Für `relate` wird keine
neue `AuditOperation` protokolliert — die Kantentabelle selbst, mit `created_at`/
`created_by` auf jeder Zeile, ist der dauerhafte Nachweis.

---

### `relate_list` — Erinnerungskanten auflisten

Read-only (`readOnlyHint: true`). Listet die typisierten Kanten auf, die mit einer
Erinnerung verbunden sind, standardmäßig in beide Richtungen, optional gefiltert nach
`relation` oder `direction`. Funktioniert für aktive und archivierte Erinnerungen.
Gibt `{ "id", "links": [...] }` zurück.

**Eingabe:**

| Parameter | Typ | Erforderlich | Standard | Beschreibung |
|---|---|---|---|---|
| `id` | `string (UUID)` | **Ja** | — | Die Erinnerung, deren Kanten aufgelistet werden sollen. |
| `relation` | `"refines" \| "contradicts" \| "derived_from" \| "about_same_entity" \| "follows"` | Nein | — | Optionaler Kantentyp-Filter. |
| `direction` | `"from" \| "to" \| "both"` | Nein | `"both"` | Kanten relativ zu `id` nach Richtung filtern. |

**Ausgabe:**

```json
{
  "id": "3f4a1b2c-...",
  "links": [
    {
      "id": 42,
      "from_id": "3f4a1b2c-...",
      "to_id": "9c2e5f10-...",
      "relation": "refines",
      "direction": "outgoing",
      "created_at": "2026-03-01T00:00:00.000Z",
      "created_by": "c1"
    }
  ]
}
```

Liefert jede Kante, die `id` berührt, in beide Richtungen, sofern `direction` sie nicht
einschränkt, jede markiert mit `outgoing` (`id` ist `from_id`) oder `incoming` (`id` ist
`to_id`). Verwendet den archiv-inklusiven Lookup, sodass Kanten einer bald zu
archivierenden Erinnerung weiterhin auflistbar bleiben. Liefert `NOT_FOUND`, falls `id`
nicht existiert.

---

### `repair` — SQLite-Zeilen wiederherstellen, veraltete Stempel migrieren oder unsynchronisierte Vektoren verifizieren

Repariert den lokalen Zustand aus externen Quellen. `mode: "from-qdrant"` (Standard)
stellt Erinnerungen aus Qdrant in der lokalen SQLite-Datenbank wieder her — verwendet
für Multi-Device-Setups, Datenwiederherstellung nach Verlust oder Onboarding neuer
Geräte. `mode: "re-embed"` migriert Erinnerungen, deren Embedding-Stempel von
`embedding.provider`/`embedding.model` abweicht — siehe
[Migration des Einbettungsmodells](#migration-des-einbettungsmodells). `mode: "reconcile"`
prüft als `vector_synced = 0` markierte Erinnerungen gegen Qdrant: Zeilen, deren Vektor
mit passender Prüfsumme/Stampel vorhanden ist, bekommen ihr Flag ohne erneutes Embedding
gesetzt, und nur wirklich fehlende Vektoren werden neu eingebettet — der Produktpfad, der
veraltete unsynchronisierte Flags in einer laufenden Datenbank aufräumt (etwa nach einer
Wiederherstellung aus einem Backup, dessen Image sie mitbrachte). Siehe auch
[Reparatur und Wiederherstellung](#reparatur-und-wiederherstellung).

> **Operator-Aktion:** Für MCP- und REST-Aufrufer zurückgehalten, sofern
> `security.expose_admin_tools: true` nicht gesetzt ist (Standard `false`). Führen Sie
> `bhgbrain repair --from-qdrant`, `bhgbrain repair --re-embed` oder
> `bhgbrain repair --reconcile` über die Befehlszeile aus (siehe
> [Freigabe von Operator-Tools](#freigabe-von-operator-tools)).

**Eingabe:**

| Parameter | Typ | Erforderlich | Standard | Beschreibung |
|---|---|---|---|---|
| `mode` | `"from-qdrant" \| "re-embed" \| "reconcile"` | Nein | `"from-qdrant"` | Welche Reparaturoperation ausgeführt wird. |
| `dry_run` | `boolean` | Nein | `false` | Wenn `true`, wird berichtet, was sich ändern würde, ohne Änderungen vorzunehmen. |
| `device_id` | `string` | Nein | — | (nur `from-qdrant`) Wiederherstellung auf Erinnerungen eines bestimmten Geräts beschränken. Schließt sich mit `all_devices` gegenseitig aus. |
| `all_devices` | `boolean` | Nein | `false` | (nur `from-qdrant`) Erinnerungen von allen Geräten ausdrücklich wiederherstellen. Schließt sich mit `device_id` gegenseitig aus. Dies ist auch das Standardverhalten, wenn keines der beiden Felder angegeben wird. |
| `include_legacy` | `boolean` | Nein | `false` | (nur `re-embed`) Auch alte Zeilen ohne jeden Embedding-Stempel einbeziehen, nicht nur Zeilen mit abweichendem Modell. |
| `batch_size` | `number` | Nein | `50` | (`re-embed`, `reconcile`) Erinnerungen pro Batch (1-500). |

**Ausgabe (`mode: "from-qdrant"`):**

```json
{
  "dry_run": false,
  "all_devices": true,
  "device_id_filter": null,
  "collections_scanned": 2,
  "points_scanned": 47,
  "already_in_sqlite": 12,
  "skipped_no_content": 3,
  "recovered": 32
}
```
Bei Angabe von `device_id` enthält `device_id_filter` diese ID und `all_devices` ist `false`; `skipped_device_filter` gibt an, wie viele Punkte der Filter ausgelassen hat. `errors` wird bei leerer Liste weggelassen oder ist ein Array von Fehlerstrings (`["Failed to insert ...: ..."]`), wenn eine Seite oder Zeile fehlgeschlagen ist.

**Hinweise:**
- Nur Punkte mit `content` in ihrem Qdrant-Payload können wiederhergestellt werden. Vor-1.3-Erinnerungen ohne Inhalt in Qdrant werden als `skipped_no_content` gemeldet.
- Wiederhergestellte Erinnerungen bewahren ihre ursprüngliche `device_id` aus dem Qdrant-Payload. Wenn keine `device_id` im Payload existiert, wird die lokale Geräte-ID verwendet.
- Wiederhergestellte Erinnerungen bewahren außerdem, welchen Embedding-Stempel (falls vorhanden) ihr Quellvektor bereits trug, statt die aktive Konfigurationsidentität zu beanspruchen — die Wiederherstellung rekonstruiert Metadaten für einen bestehenden Vektor, sie erzeugt keinen neuen.
- Die gleichzeitige Angabe von `device_id` und `all_devices: true` wird als ungültige Eingabe abgelehnt.
- Nach der Wiederherstellung führen Sie `npm run build` aus und starten Sie den Server bei Bedarf neu. Die wiederhergestellten Erinnerungen sind sofort für Suche und Recall verfügbar.

**Ausgabe (`mode: "re-embed"`, `dry_run: true`):**

```json
{
  "mode": "re-embed",
  "dry_run": true,
  "active_identity": "openai/text-embedding-3-small@1536",
  "expected_identity": "openai/text-embedding-3-large@3072",
  "include_legacy": false,
  "would_re_embed": 118
}
```

(`expected_identity` ist `null`, wenn noch keine Identität übernommen wurde.)

**Ausgabe (`mode: "re-embed"`, `dry_run: false`):**

```json
{
  "mode": "re-embed",
  "dry_run": false,
  "active_identity": "openai/text-embedding-3-small@1536",
  "include_legacy": false,
  "updated": 118,
  "failed": 0,
  "remaining": 0,
  "bound_reached": false,
  "converged": true
}
```

**Hinweise:**
- Die Auswahl basiert auf dem Stempel selbst, sodass ein unterbrochener Lauf sicher fortgesetzt wird — bereits neu gestempelte Zeilen passen beim nächsten Aufruf einfach nicht mehr auf die Auswahlbedingung.
- Ein Embed/Upsert-Fehler pro Erinnerung wird isoliert (in `failed` gezählt, für einen späteren Lauf belassen), statt den gesamten Batch abzubrechen.
- `converged: true` bedeutet, dass keine veralteten Stempel mehr verbleiben (im Rahmen des angeforderten `include_legacy`); die erwartete Identität des Stores wird aktualisiert, und die `embedding`-Health-Degradation verschwindet sofort, ohne Neustart.
- Unabhängig von `security.expose_admin_tools` über die CLI verfügbar: `bhgbrain repair --re-embed [--include-legacy] [--batch-size <n>] [--dry-run]`.

**Ausgabe (`mode: "reconcile"`, `dry_run: true`):**

```json
{
  "mode": "reconcile",
  "dry_run": true,
  "unsynced_vectors": 24
}
```

**Ausgabe (`mode: "reconcile"`, `dry_run: false`):**

```json
{
  "mode": "reconcile",
  "dry_run": false,
  "verified": 22,
  "re_embedded": 2,
  "failed": 0,
  "remaining": 0,
  "bound_reached": false
}
```

**Hinweise:**
- `verified` zählt Zeilen, deren bestehender Qdrant-Vektor bestätigt wurde (Prüfsumme und Embedding-Stempel stimmen überein) und deren `vector_synced`-Flag gesetzt wurde — für sie wurde kein Embedding-Provider-Aufruf getätigt (vor dem Setzen des Flags wird außerdem der aktuelle Metadaten-Payload des Punkts geschrieben, damit ein durch eine fehlgeschlagene Metadaten-Aktualisierung veralteter Payload aktualisiert statt hinter dem gesetzten Flag verborgen wird).
- `re_embedded` zählt Zeilen, deren Vektor wirklich fehlte oder abweichte und im selben Lauf aus dem SQLite-Inhalt neu aufgebaut wurde.
- `failed` zählt nur Zeilen, die die Wiederaufbau-Passage nicht erneut einbetten konnte: Zeilen, deren Stempel-Lesevorgang in der Verifizierung fehlschlug, bleiben unsynchronisiert und werden im selben Lauf von der Wiederaufbau-Passage erneut versucht — sie werden niemals doppelt gezählt.
- Der Verifizierungsdurchlauf ist begrenzt (Batch-Größe, Zeit und Batch-Obergrenze) und wiederaufnehmbar: Ein unterbrochener Lauf setzt beim nächsten Aufruf einfach die verbleibenden unsynchronisierten Zeilen fort. Beide Durchläufe teilen sich ein gemeinsames Budget von 60 s, doch der Verifizierungsdurchlauf darf höchstens die Hälfte davon nutzen — die anschließende Wiederaufbau-Passage erhält immer mindestens 30 s, sodass Zeilen, die einen echten Wiederaufbau brauchen, im selben Lauf aufgebaut werden, statt dass das gesamte Budget für Stamp-Lesevorgänge ausgegeben wird, die sich beim nächsten Aufruf identisch wiederholen. Der Fortschritt wird über beide Passagen hinweg gemeldet.
- Unabhängig von `security.expose_admin_tools` über die CLI verfügbar: `bhgbrain repair --reconcile [--batch-size <n>] [--dry-run]`.

---

### `consolidate` — Auffinden und Zusammenführen von Duplikat-Clustern

Findet und führt nahezu doppelte, bereits vorhandene Erinnerungen zusammen — schließt die Lücke auf der Lesenseite, die die schreibzeitige Duplikaterkennung offen lässt. Die Duplikaterkennung (siehe [Deduplizierung](#deduplizierung)) vergleicht einen eingehenden Schreibvorgang immer nur mit dem bereits Gespeicherten; nichts schaut *rückwärts* über bereits existierende Erinnerungen. Importe und Schreibvorgänge während eines Ausfalls (ein Embedding-Provider-Ausfall, der auf eine losere Checksum/Jaccard-Heuristik zurückfällt) hinterlassen regelmäßig Beinahe-Duplikate, die die schreibzeitige Duplikaterkennung im Nachhinein strukturell nicht erfassen kann. `action: "list"` durchsucht einen Namensraum/eine Collection nach Clustern von Beinahe-Duplikaten mittels einer begrenzten, paginierten Ähnlichkeitsabfrage pro Punkt (niemals ein vollständiger paarweiser Scan); `action: "merge"` führt ein explizit vom Menschen gewähltes Cluster in eine Ziel-Erinnerung zusammen und nutzt dabei denselben Archivierungsübergang wie das `review`-Werkzeug pro Quelle. Es gibt keinen automatischen oder geplanten Merge-Pfad — `merge` erfordert immer eine explizite `target_id` und `source_ids`.

**Eingabe:**

| Parameter | Typ | Erforderlich | Standard | Beschreibung |
|---|---|---|---|---|
| `action` | `"list" \| "merge"` | **Ja** | - | Welche Operation ausgeführt werden soll. |
| `namespace` | `string` | Nein | `"global"` | Namensraum-Geltungsbereich. |
| `collection` | `string` | Nein | `"general"` | Collection-Geltungsbereich. Cluster überspannen niemals mehrere Collections. |
| `cursor` | `string` | Nein | - | (nur `list`) Paginierungs-Cursor aus einem vorherigen `list`-Aufruf. |
| `min_cluster_size` | `integer (>= 2)` | Nein | `2` | (nur `list`) Cluster, die kleiner sind, werden aus dem Ergebnis entfernt. |
| `target_id` | `string (UUID)` | Erforderlich für `merge` | - | Die Erinnerung, in die alle Quellen zusammengeführt werden. Inhalt und Embedding bleiben unverändert. |
| `source_ids` | `array<string (UUID)>` | Erforderlich für `merge` | - | Erinnerungs-IDs, die in `target_id` zusammengeführt und archiviert werden. Darf `target_id` nicht enthalten. |

**Ausgabe (`action: "list"`):**

```json
{
  "clusters": [
    {
      "members": [
        {
          "id": "3f4a1b2c-...",
          "summary": "Deployment-Runbook für den Payments-Service",
          "tags": ["deployment", "runbook"],
          "importance": 0.7,
          "access_count": 4,
          "updated_at": "2026-02-01T00:00:00.000Z"
        },
        {
          "id": "9c2e5f10-...",
          "summary": "Payments-Service Deployment-Runbook (v2)",
          "tags": ["deployment"],
          "importance": 0.5,
          "access_count": 1,
          "updated_at": "2026-01-15T00:00:00.000Z"
        }
      ],
      "suggested_target": "3f4a1b2c-..."
    }
  ],
  "cursor": null
}
```

Erinnerungen werden zu einem Cluster gruppiert, wenn sie innerhalb der gescannten Seite durch eine Ähnlichkeitskante bei oder über `consolidation.similarity_threshold` (Standard `0.9` — bewusst unterhalb der schreibzeitigen UPDATE-Schwellenwerte der Duplikaterkennung, sodass `list` Kandidaten aufzeigt, die die Duplikaterkennung selbst nicht automatisch zusammengeführt hätte) verbunden sind. `suggested_target` ist **nur ein Hinweis**: das Mitglied mit der höchsten `importance` (bei Gleichstand entscheidet `access_count`, dann die zuletzt aktualisierte `updated_at`). `merge` leitet `target_id` niemals daraus ab — ein Aufrufer muss sie explizit benennen. `cursor` ist `null`, sobald die gescannte Seite kleiner als `consolidation.max_scan_per_call` ist; zum Fortsetzen des Scans über mehrere Aufrufe hinweg zurückgeben.

Die Nachbarschaftsabfragen, die eine gescannte Seite benötigt, laufen mit höchstens
`consolidation.neighbor_discovery_concurrency` (Standard `8`) gleichzeitig — begrenzt,
damit eine große Seite weder eine Abfrage nach der anderen seriell abarbeitet noch alle
Abfragen der Seite gleichzeitig auslöst. Läuft der Fan-out noch, wenn
`consolidation.neighbor_discovery_deadline_ms` (Standard `10000`) abgelaufen ist, kehrt
`list` vorzeitig mit einem nicht-null `cursor` zurück, der direkt nach dem letzten
Mitglied fortsetzt, dessen Nachbarn aufgelöst wurden — ein Mitglied, das die Frist vorher
abgeschnitten hat, wird in diesem Aufruf keinem Cluster zugeordnet und beim nächsten
`list`-Aufruf mit diesem Cursor (mit neuer Nachbarschaftssuche) erneut aufgegriffen.

**Ausgabe (`action: "merge"`):**

```json
{ "target_id": "3f4a1b2c-...", "merged": ["9c2e5f10-..."], "failed": [], "failures": [] }
```

Bei Erfolg werden die `tags` des Ziels zur Vereinigung seiner eigenen Tags und aller Quell-Tags, seine `importance` wird zum Maximum über Ziel und alle Quellen, und sein `merged_from`-Feld verzeichnet jede zusammengeführte Quell-ID (kommagetrennt, an einen etwaigen vorherigen Wert angehängt — eine Erinnerung kann im Laufe ihres Lebens Ziel mehrerer Konsolidierungen sein). Jede Quelle wird über denselben Übergang archiviert, den die `archive`-Aktion von `review` verwendet: Vektor und Kanten entfernt, nur Zusammenfassung/Tags/Stufe in `memory_archive` aufbewahrt, und ein `ARCHIVE`-Audit-Ereignis mit `action: "consolidate"` und `merged_into` (verweist auf das Ziel) wird aufgezeichnet. Auch die vorherigen `tags`/`importance` des Ziels werden nicht gesichert, daher ist `consolidate` mit `destructiveHint: true` annotiert — der vollständige Quellinhalt kann über die Server-Tools nicht wiederhergestellt werden (`review restore` liefert nur einen Zusammenfassungs-Stub). Lehnt mit `INVALID_INPUT` ab, wenn `target_id` in `source_ids` enthalten ist oder eine Quelle zu einem anderen Namensraum/einer anderen Collection als das Ziel gehört (in diesem Fall wird nichts archiviert), und mit `NOT_FOUND`, wenn eine Quell-ID nie existiert hat. Eine bereits archivierte Quelle wird stillschweigend übersprungen statt abgelehnt, sodass ein erneuter `merge`-Aufruf nach einem teilweise erfolgreichen Versuch sicher ist. Schlägt die Archivierung einer Quelle mittendrin fehl, unterscheiden die Arrays `merged`/`failed` in der Antwort, was erfolgreich war und was nicht — die fehlgeschlagene Quelle bleibt aktiv, nicht sowohl archiviert als auch nicht gelöscht.

---

## Docker

BHGBrain bietet offiziellen Docker-Support mit zwei Bereitstellungsmodi: selbst gehostetes Qdrant (Sidecar-Container) und Qdrant Cloud (extern).

### Schnellstart

```bash
# 1. Umgebung kopieren und konfigurieren (optional — eine fehlende .env
#    bricht den Start nicht mehr ab; für Embeddings wird trotzdem OPENAI_API_KEY benötigt).
cp .env.example .env
# .env mit Ihrem OPENAI_API_KEY und weiteren Einstellungen bearbeiten

# 2a. Selbst gehostetes Qdrant (inklusive Qdrant-Sidecar)
docker compose --profile self-hosted up

# 2b. Qdrant Cloud (kein Sidecar, BHGBRAIN_QDRANT_URL in .env konfigurieren)
docker compose up
```

Der Server ist unter `http://localhost:3721` erreichbar (standardmäßig nur auf
Host-Loopback veröffentlicht). Gesundheitszustand prüfen mit:

```bash
curl http://localhost:3721/health/live
```

Der eigene `HEALTHCHECK` des Containers fragt aus demselben Grund `/health/live` ab:
er läuft ohne Anmeldedaten, und der vollständige Diagnose-Snapshot `/health` erfordert
Bearer-Auth (siehe [Gesundheitszustand & Metriken](#gesundheitszustand--metriken)).

### Sicherheitsstandards

Der Container bindet die API an `0.0.0.0`, damit der veröffentlichte Port erreichbar ist,
und ist **standardmäßig authentifiziert**:

- Ist `BHGBRAIN_TOKEN` nicht gesetzt, **generiert** der Entrypoint beim ersten Start
  ein Bearer-Token und speichert es dauerhaft unter `/data/bhgbrain-token` (Datei-Modus
  nur für den Besitzer). Der Token-Wert selbst wird nie in die Container-Logs
  geschrieben — nur der Pfad, unter dem er gespeichert wurde —, sodass `docker compose
  logs` allein niemals ein gültiges Zugangstoken preisgeben kann. Abrufen mit:

  ```bash
  docker compose exec bhgbrain cat /data/bhgbrain-token
  ```

- Stellen Sie Ihr eigenes stabiles Token bereit, indem Sie `BHGBRAIN_TOKEN` in `.env` setzen:

  ```bash
  echo "BHGBRAIN_TOKEN=$(openssl rand -hex 24)" >> .env
  ```

- Der veröffentlichte Port wird auf Host-Loopback abgebildet (`127.0.0.1:3721:3721`),
  sodass die API standardmäßig nicht im LAN erreichbar ist. Ändern Sie das Mapping in
  `docker-compose.yml`, um sie extern verfügbar zu machen.

- Der Qdrant-Sidecar des `self-hosted`-Profils ist aus demselben Grund nur auf Loopback
  gebunden (`127.0.0.1:6333:6333`) — Qdrant hat in diesem Stack keine eigene
  Authentifizierung, sodass sonst jeder gespeicherte Vektor/jedes Payload für jeden im
  LAN erreichbar wäre. Erweitern Sie das Port-Mapping nur hinter Ihrem eigenen
  authentifizierten Reverse-Proxy/Ihrer eigenen Firewall.

- Um bewusst **ohne** Authentifizierung zu laufen, setzen Sie
  `BHGBRAIN_ALLOW_UNAUTHENTICATED=true` (der Server protokolliert eine Warnung; nicht
  empfohlen bei Nicht-Loopback-Bindungen).

Der Container läuft außerdem als Nicht-root-Benutzer (`node`).

Das Image setzt außerdem `NODE_ENV=production` als zusätzliche Absicherung (verringert
Express' Entwicklungsmodus-Overhead). Das ist nicht der Grund, warum Fehlerantworten
keine Stack-Traces preisgeben — das garantiert die abschließende JSON-Fehler-Middleware
in jeder Umgebung, ob Container oder nicht —, aber es ist trotzdem eine sinnvolle
Voreinstellung für ein Laufzeit-Image.

### Compose-Profile

| Befehl | Was läuft |
|---------|-----------|
| `docker compose --profile self-hosted up` | BHGBrain + Qdrant-Sidecar (Port 6333) |
| `docker compose up` | Nur BHGBrain (Verbindung zu Qdrant Cloud über Umgebungsvariablen) |

### Docker-Umgebungsvariablen

Diese `BHGBRAIN_*`-Umgebungsvariablen überschreiben, wenn gesetzt, Werte aus `/data/config.json` (`$BHGBRAIN_DATA_DIR/config.json`). Alle anderen Einstellungen — etwa `embedding.provider`, `embedding.azure.resource_name`, `llm.base_url` oder `security.expose_admin_tools` — existieren nur in der Datei: Bearbeiten Sie `/data/config.json` und starten Sie den Container neu.

| Variable | Config-Feld | Standard im Container | Beschreibung |
|----------|-------------|---------------------|-------------|
| `BHGBRAIN_DATA_DIR` | `data_dir` | `/data` | Pfad des Container-Volumes |
| `BHGBRAIN_HTTP_HOST` | `transport.http.host` | `0.0.0.0` | Bind-Adresse |
| `BHGBRAIN_HTTP_PORT` | `transport.http.port` | `3721` | HTTP-Port |
| `BHGBRAIN_QDRANT_MODE` | `qdrant.mode` | `embedded` | `embedded` oder `external` |
| `BHGBRAIN_QDRANT_URL` | `qdrant.external_url` | — | Qdrant-Endpunkt-URL |
| `BHGBRAIN_REQUIRE_LOOPBACK` | `security.require_loopback_http` | `false` | Loopback-Beschränkung |
| `BHGBRAIN_ALLOW_UNAUTHENTICATED` | `security.allow_unauthenticated_http` | `false` | Auth-Prüfung überspringen |
| `BHGBRAIN_LOG_LEVEL` | `observability.log_level` | `info` | Log-Ausführlichkeit |

Zusätzlich die bestehenden Laufzeit-Variablen: `OPENAI_API_KEY`, `BHGBRAIN_TOKEN`, `QDRANT_API_KEY`, `BHGBRAIN_DEVICE_ID`.

### Volume

Das `/data`-Volume (`BHGBRAIN_DATA_DIR`) speichert die SQLite-Datenbank (`brain.db`), `config.json`, Sicherungen (`backups/`) und das generierte Bearer-Token (`bhgbrain-token`) dauerhaft über Container-Neustarts hinweg. Da das Image kein `--config` übergibt, wird **`/data/config.json`** beim ersten Start geschrieben und bei jedem weiteren Start gelesen — bearbeiten Sie `/data/config.json` (über einen Host-Bind-Mount wie `/opt/bhgbrain/data/config.json` oder im Container) und starten Sie den Container neu, damit dateibasierte Einstellungen wirksam werden.

### Bootstrap beim ersten Start

Wenn ein Container mit einem leeren `/data`-Volume startet und sich mit einer Qdrant-Instanz verbindet, die bereits Erinnerungen enthält, befüllt BHGBrain die lokale SQLite-Datenbank automatisch aus Qdrant über `bootstrapFromQdrant()`. Ein manueller `repair`-Schritt ist nicht erforderlich. Diese automatische Befüllung ist bewusst nicht auf ein Gerät beschränkt — sie stellt die Erinnerungen aller Geräte auf der frischen, leeren Datenbank wieder her. Ein anschließend manuell ausgeführtes `bhgbrain repair --from-qdrant` beschränkt sich standardmäßig nur auf die Erinnerungen des aktuellen Geräts (übergeben Sie `--all-devices`, um dies zu erweitern); siehe [CLI-Referenz](#cli-referenz).

### Image erstellen

```bash
docker build -t bhgbrain .
```

Das Image verwendet einen mehrstufigen Build auf `node:22-slim` (~200MB Endgröße). Der Healthcheck nutzt das native `fetch()` von Node.js — kein `curl` erforderlich.

### Azure-VM mit Tailscale

Um einen gemeinsamen Server auf einer Azure-Linux-VM zu betreiben, den Ihre Geräte privat über ein [Tailscale](https://tailscale.com)-Tailnet erreichen, ohne eingehende Ports zum Internet, folgen Sie **[docs/deploy-azure-vm-tailscale.md](docs/deploy-azure-vm-tailscale.md)** (Anleitung auf Englisch). Sie beschreibt das Anlegen der VM, die Installation von Docker und Tailscale, eine passende Compose-Datei ([`deploy/azure-vm/docker-compose.yml`](deploy/azure-vm/docker-compose.yml)), Tailscale-Zugriffsregeln, die Anbindung des MCP-Clients jedes Geräts sowie den laufenden Betrieb (Redeploys, Backups, Token-Rotation).

---

## Upgrade

### 1.36 → 1.37 (Azure-Entra-Authentifizierung für Foundry)

**Keine manuelle Migration erforderlich.** Alle bestehenden Installationen
behalten die Standard-Zugangsmodi `"api-key"` und verhalten sich genau wie
zuvor.

- **Schlüssellose Azure-AI-Foundry-Aufrufe.** Mit `embedding.azure.auth: "entra"`
  sendet der Azure-Embedding-Anbieter ein Microsoft-Entra-Token der Managed
  Identity statt des `api-key`-Headers, und `AZURE_FOUNDRY_API_KEY` wird nicht
  gelesen. Mit `llm.auth: "entra"` gilt dasselbe für jedes Chat-Feature
  (Extraktion, Zusammenfassung, Rerank, Query-Expansion,
  Widerspruchserkennung, Distillation) gegen `llm.base_url` (bei Foundry müssen
  die Feature-Modelle Deployment-Namen sein). Neuer Abschnitt `entra` in der
  Konfiguration: `scope` (Standard `https://cognitiveservices.azure.com/.default`)
  und `client_id` (Standard null = system-assigned Identity). Die Identität
  benötigt **Cognitive Services OpenAI User** auf dem Konto;
  `scripts/azure/Deploy-AzureFoundry.ps1 -ManagedIdentityPrincipalId <id> [-ChatModel <modell>] [-DisableKeyAuth]`
  richtet sie ein und schreibt die Konfiguration. Neue Laufzeitabhängigkeit
  `@azure/identity`.
- Siehe [Azure Entra ID (Managed Identity)](#azure-entra-id-managed-identity).

### 1.35 → 1.36 (MCP 2026-07-28 & SDK v2)

**Abhängigkeitsänderung (keine Konfigurations- oder Datenmigration):** BHGBrain bedient
jetzt die MCP-Revision **`2026-07-28`** auf **MCP TypeScript SDK v2** und ersetzt
`@modelcontextprotocol/sdk` durch **`@modelcontextprotocol/server`** und
**`@modelcontextprotocol/node`** zur Laufzeit (sowie **`@modelcontextprotocol/client`**
für Tests). Bestehende Konfigurationen und gespeicherte Erinnerungen benötigen keine
Änderungen.

- **Beide Protokollären auf einem Endpunkt:** `2026-07-28`-Clients verbinden sich ohne
  Handshake (`server/discover`, pro Anfrage geprüfte Header `MCP-Protocol-Version`,
  `Mcp-Method` und `Mcp-Name` gegen den Body, `400` bei Abweichung oder nicht
  unterstützter Version). `2025`-Ära-Clients (etwa `2025-11-25`) funktionieren
  weiterhin zustandslos auf HTTP (`application/json`-Antworten, keine `Mcp-Session-Id`,
  `405` bei `GET`/`DELETE`) und stdio.
- **Abbruch und Fortschritt:** `import`, `repair` (`from-qdrant` und `re-embed`),
  `consolidate list` und `backup create` stoppen am nächsten sicheren Punkt bei
  Verbindungstrennung oder Abbruch und protokollieren `tool_cancelled` mit
  `units_completed`. `import` und `repair` senden `notifications/progress`, wenn der
  Aufrufer `_meta.progressToken` mitgibt.
- **Beobachtbarkeit und Caching:** neues Log-Ereignis `mcp_request` und Zähler
  `bhgbrain_mcp_requests_total{era}` (`modern`/`legacy`), `status="cancelled"` bei
  `bhgbrain_tool_calls_total`, sowie `cacheScope: "public"`, `ttlMs: 300000` auf
  `2026-07-28`-Listen-/Discovery-Ergebnissen (`resources/read` bleibt `private`, `0`).
- **Client-Hinweis (SDK v2 `Client`):** Ein v2-`Client` verwendet standardmäßig
  `versionNegotiation.mode: 'legacy'`; übergeben Sie
  `{ versionNegotiation: { mode: 'auto' } }` (oder `{ mode: { pin: '2026-07-28' } }`),
  um `2026-07-28` auszuhandeln. Claude Code handelt `2026-07-28` (`modern`) aus;
  Kimi CLI verbindet sich derzeit als `2025-11-25` (`legacy`), was auf demselben
  Endpunkt bedient wird.

**Rollback:** Stellen Sie das vorherige Image/Paket erneut bereit; weder Daten noch
Konfiguration werden in irgendeine Richtung migriert.

### 1.34 → 1.35 (Operator-Aktionen & Aufteilung der Read-only-Tools)

**Breaking Changes:**

1. **Operator-Aktionen sind standardmäßig nur über die CLI verfügbar (`security.expose_admin_tools: false`).**
   `repair` wird über MCP/REST nicht mehr aufgeführt oder ausgeführt, und `backup`
   akzeptiert über MCP/REST nur noch `create` und `list` (`restore` wird mit
   `INVALID_INPUT` abgelehnt). Führen Sie `bhgbrain backup restore <path>` und
   `bhgbrain repair --re-embed` / `bhgbrain repair --from-qdrant` über die Shell aus,
   oder setzen Sie `{ "security": { "expose_admin_tools": true } }` in `config.json`,
   um die bisherige MCP-/REST-Oberfläche wiederherzustellen. `backup create` und
   `backup list` sind unverändert, geplante/CLI-Sicherungen sind nicht betroffen.
   Siehe [Freigabe von Operator-Tools](#freigabe-von-operator-tools) (einschließlich
   des Rollback-Hinweises, `security.expose_admin_tools` aus einer neu geschriebenen
   `config.json` vor einem Downgrade zu entfernen).
2. **Leseaktionen wurden aus fünf Schreib-Tools in fünf Read-only-Tools verschoben:**
   - `collections` `list` → `collections_list`
   - `category` `list` / `get` → `category_get` (`name` weglassen, um alle aufzulisten)
   - `revisions` `list` → `revisions_list`
   - `review` `list` → `review_list`
   - `relate` `list` → `relate_list`

   Ein Aufruf einer entfernten Aktion am Schreib-Tool schlägt jetzt mit
   `INVALID_INPUT` fehl und nennt die verbleibenden Aktionen. `backup`, `bootstrap`
   und `consolidate` behalten ihre `list`-Aktionen.
3. **Tool-Annotationen entsprechen jetzt dem Code:** `remember`, `import`, `review`
   und `consolidate` deklarieren `destructiveHint: true`. Clients, die destruktive
   Tool-Aufrufe bestätigen, fragen jetzt auch vor `remember` und `import`.

---

### 1.34.14 → 1.34.15 (HTTP-Origin- und Host-Validierung)

**Breaking für einen Fall:** Ein unauthentifizierter Server (kein `BHGBRAIN_TOKEN`), der über einen Nicht-Loopback-Namen erreicht wird — z. B. ein offener Container (`BHGBRAIN_ALLOW_UNAUTHENTICATED=true`), der im LAN als `http://nas:3721` erreichbar ist — antwortet jetzt mit `403 FORBIDDEN`, bis dieser Name in `security.allowed_hosts` in `config.json` eingetragen ist. Server mit Bearer-Token und CLI-/Agent-Clients, die keinen `Origin`-Header senden, benötigen keine Konfigurationsänderung; `/health/live` und `/health/ready` bleiben von der `Host`-Prüfung ausgenommen. Siehe [Origin- und Host-Prüfungen](#sicherheit).

**Hinweis zum Rollback:** Der Server schreibt `config.json` nur beim ersten Start (oder wenn sich `device.id` ändert). Eine von 1.34.15 neu geschriebene `config.json` enthält `security.allowed_origins` und `security.allowed_hosts`, die das strikte Schema früherer Versionen ablehnt; entfernen Sie bei einem Rollback auf eine frühere Version diese beiden Schlüssel aus `config.json`.

### 1.3 → 1.4 (Resilienz & Observability)

**Keine manuelle Migration erforderlich.** Alle neuen Funktionen verwenden abwärtskompatible Standardwerte.

Neuerungen:

- **Circuit-Breaker** für OpenAI und Qdrant. Überschreiten aufeinanderfolgende Fehler den Schwellenwert (Standard 5), öffnet sich der Breaker und unterbricht Anfragen für 30 Sekunden, bevor er die Wiederherstellung testet. Zustände sind im Health-Endpunkt sichtbar (Feld `circuitBreakers`). Konfiguration über `resilience.circuit_breaker` in `config.json`.
- **Azure-Einbettungsanbieter.** Unterstützung für Azure AI Foundry (Azure-OpenAI-kompatibler Embeddings-Endpunkt) hinzugefügt. Konfigurieren Sie `embedding.provider: "azure-foundry"` und stellen Sie `embedding.azure.resource_name` sowie die Umgebungsvariable `AZURE_FOUNDRY_API_KEY` bereit.
- **Azure-Rollout-Leitfaden.** Behandeln Sie `embedding.model` als den Azure-Deployment-Namen, validieren Sie die Abrufqualität in einem Canary-Namensraum oder einer Canary-Collection vor der Umstellung, und führen Sie ein Rollback durch, indem Sie `embedding.provider` zurück auf `"openai"` setzen und den Prozess neu starten.
- **Perzentil-Metriken.** Histogramm-Metriken geben jetzt neben den bestehenden `_avg`- und `_count`-Suffixen auch `_p50`, `_p95` und `_p99` aus.
- **Härtung der Post-Restore-Abgleichung.** `backup.restore` erwirbt jetzt über `beginRestoreOperation()` eine Fail-Safe-Sperre, isoliert Fehler bei der Vektor-Abgleichung pro Schritt und schreibt den Fortschritt inkrementell fest. Ein Fehler des Vektor-Stores während der Abgleichung liefert einen degradierten Bereitschaftsstatus statt eines vollständigen Wiederherstellungsfehlers.
- **stdio-Log-Routing.** Strukturierte Pino-Logs werden nach stderr umgeleitet, wenn `--stdio` aktiv ist, um eine Beschädigung des MCP-JSON-RPC-Handshakes auf stdout zu verhindern.
- **Typsicherheit.** Interne `as any`-Casts wurden im gesamten Codebase durch typisierte Interfaces und `SqlParams` ersetzt.
- **Testabdeckung.** Neue Testsuiten für die Module Embedding, HTTP-Transport, Metriken, Logger, Health und CLI.

**Neuer Konfigurationsabschnitt**:
```jsonc
{
  "resilience": {
    "circuit_breaker": {
      "failure_threshold": 5,       // aufeinanderfolgende Fehler bis zum Öffnen
      "open_window_ms": 30000,      // ms bis zur Half-Open-Probe
      "half_open_probe_count": 1    // Proben bis zum Schließen
    }
  }
}
```

**Azure-Einbettungskonfiguration** (fügt `embedding.azure` hinzu):
```jsonc
{
  "embedding": {
    "provider": "azure-foundry",
    "model": "my-embedding-deployment",
    "dimensions": 1536,
    "azure": {
      "resource_name": "my-foundry-resource"
    }
  }
}
```

---

### 1.2 → 1.3 (Multi-Device-Speicher & Datenresilienz)

**Keine manuelle Migration erforderlich.** BHGBrain aktualisiert automatisch beim Start.

Was beim ersten Start nach dem Upgrade passiert:

- **SQLite**: Eine nullable `device_id`-Spalte wird zur Tabelle `memories` hinzugefügt. Vorhandene Erinnerungen behalten `device_id = null` (vor der Migration).
- **Qdrant**: Ein `device_id`-Schlüsselwort-Index wird auf jeder Sammlung erstellt (verwaltet durch `ensureCollection`).
- **Konfiguration**: Ein `device.id`-Feld wird aufgelöst (aus Konfiguration, Umgebungsvariable oder Hostname) und in `config.json` persistiert.
- **Schreibpfad**: Alle neuen Erinnerungen speichern `content`, `summary` und `device_id` im Qdrant-Payload neben der Vektoreinbettung.
- **Suchpfad**: Wenn eine Erinnerung in Qdrant existiert, aber nicht im lokalen SQLite, wird das Suchergebnis aus dem Qdrant-Payload konstruiert, anstatt verworfen zu werden.

**Neues Tool**: `repair` — rekonstruiert lokales SQLite aus Qdrant. Führen Sie dies auf jedem Gerät mit einer leeren oder unvollständigen SQLite-Datenbank aus, um gemeinsame Erinnerungen wiederherzustellen.

**Neuer Konfigurationsabschnitt**:
```jsonc
{
  "device": {
    "id": "my-workstation"  // optional — wird automatisch aus dem Hostnamen generiert, wenn nicht angegeben
  }
}
```

**Abwärtskompatibel**: Vor-1.3-Erinnerungen ohne `device_id` oder Inhalt in Qdrant funktionieren weiterhin normal. Sie können lediglich nicht über das `repair`-Tool wiederhergestellt werden.

**Verfeinerungen nach 1.3 (1.4.10)**: Ein Audit des Multi-Device-Features fand und behob eine echte Migrationslücke sowie einige Vertragsabweichungen:

- Der `device_id`-Qdrant-Payload-Index wird jetzt bei jedem `ensureCollection`-Aufruf **bedingungslos** sichergestellt, nicht nur bei der Erstellung einer neuen Sammlung — Sammlungen, die vor diesem Feature erstellt wurden, werden nun ebenfalls migriert.
- `BHGBRAIN_DEVICE_ID` hat jetzt **Vorrang** vor einer persistierten `device.id`, entsprechend dem an anderer Stelle verwendeten „Umgebungsvariablen gewinnen"-Vertrag. Überschreibt sie einen persistierten Wert, wird der neue Wert erneut persistiert.
- `config.json` wird nur neu geschrieben, wenn die Geräte-ID neu generiert oder durch einen Umgebungsvariablen-Override geändert wurde, nicht bei jedem Start.
- Das `repair`-Tool erhielt ein explizites `all_devices`-Boolean, das sich mit `device_id` gegenseitig ausschließt, als dokumentierter All-Devices-Pfad (das bisherige implizite Verhalten „`device_id` weglassen" funktioniert unverändert weiter).

---

### 1.0 → 1.2 (Gestufter Speicherlebenszyklus)

**Keine manuelle Migration erforderlich.** BHGBrain aktualisiert bestehende Datenbanken beim Start automatisch.

Was beim ersten Start nach dem Upgrade passiert:

- Das SQLite-Schema wird in-place migriert – neue Spalten (`retention_tier`, `expires_at`, `decay_eligible`, `review_due`, `archived`, `vector_synced`) werden mit sicheren Standardwerten zur Tabelle `memories` hinzugefügt.
- Allen vorhandenen Erinnerungen wird `retention_tier = T2` (Standard-Aufbewahrung, standardmäßig 90-Tage-TTL) zugewiesen.
- Qdrant-Sammlungen bleiben unverändert – keine Neu-Indizierung erforderlich.
- Bestehende `config.json`-Dateien sind vollständig vorwärtskompatibel. Neue Konfigurationsfelder (`retention.tier_ttl`, `retention.tier_budgets` usw.) werden aus den Standardwerten angewendet.

**Sicherung vor dem Upgrade empfohlen** (Vorsichtsmaßnahme):

```bash
bhgbrain backup create
```

Die Sicherung wird im Datenverzeichnis gespeichert (`%LOCALAPPDATA%\BHGBrain\` unter Windows, `~/.bhgbrain/` unter Linux/macOS).

---

## Verhaltenshinweise

### Löschsemantik für Sammlungen

`collections.delete` lehnt nicht leere Sammlungen standardmäßig ab — wobei „nicht leer" jede nicht archivierte Zeile mitzählt, einschließlich abgelaufener oder auf Löschung wartender (`deletion_pending`) Zeilen, die ein Löschvorgang ohne `force` sonst vor der Archivierung durch die Retention hart löschen würde. Verwenden Sie `force: true`, um zu überschreiben. Ein Löschvorgang ohne `force` prüft außerdem erneut, nachdem die Qdrant-Sammlung entfernt wurde: Zeilen, die währenddessen hinzukamen, bleiben erhalten (als nicht synchronisiert markiert), und die Löschung wird abgelehnt — genau wie bei einer nicht leeren Sammlung:

```json
{
  "action": "delete",
  "namespace": "global",
  "name": "general",
  "force": true
}
```

### Aktivierung der Sicherungswiederherstellung

`backup.restore` lädt den Laufzeit-SQLite-Zustand vor der Rückgabe des Erfolgs neu. Wiederherstellungsantworten enthalten `metadata_activated: true`, wenn die wiederhergestellten Daten sofort aktiv sind. Der Server muss nicht neu gestartet werden.

Die Wiederherstellung erwirbt eine Fail-Safe-Sperre (`beginRestoreOperation()`, zusätzlich zur prozessübergreifenden `.restore.lock`-Datei und der eigenen Sperrprüfung jeder Mutation — siehe [Aus Sicherung wiederherstellen](#aus-sicherung-wiederherstellen)), die gleichzeitige Schreibvorgänge blockiert, während der Kandidat in einer Scratch-Kopie validiert, die Live-/Kandidat-Datenbankdateien ausgetauscht und die wiederhergestellten Vektoren auf Abweichungen und Überschuss gegenüber Qdrant geprüft werden. Vektoren werden **nicht** bedingungslos geleert und neu eingebettet: Nur Erinnerungen, deren Inhalts-Prüfsumme von Qdrant abweicht (oder dort fehlt), werden für ein erneutes Embedding markiert, sodass eine Wiederherstellung ohne Abweichungen abgeschlossen wird, ohne den Embedding-Anbieter überhaupt aufzurufen. Wenn sich das Embedding-Modell/die Dimensionen seit der Erstellung des Backups geändert haben, greift stattdessen ein vollständiger Neuaufbau; wenn der Qdrant-Zustand einfach nicht gelesen werden kann (ein vorübergehender Ausfall), wird der Bestand konservativ neu eingebettet, ohne etwas zu löschen, und als eigene Ursache `inspection-failed` gemeldet, statt fälschlich als Modelländerung eingestuft zu werden.

Sobald die Drift-/Überschuss-Prüfung abgeschlossen ist, wird die Sperre freigegeben — das erneute Embedding der abweichenden Teilmenge (falls vorhanden) läuft in einer begrenzten Hintergrundaufgabe (Timeout und Batch-Obergrenze pro Durchlauf), anstatt den Wiederherstellungsaufruf zu blockieren oder andere Schreibvorgänge währenddessen aufzuhalten. Bei vorübergehenden Fehlern wird automatisch mit Backoff wiederholt; falls die Abgleichung nie vollständig aufholt, meldet `health://status` weiterhin `vector_reconciliation.state: "pending"` (oder `"reconciling"`, während ein Durchlauf läuft), anstatt die semantische Suche stillschweigend leer zu lassen. Der Fortschritt wird in Batch-Granularität auf die Festplatte geschrieben, sodass ein harter Absturz während der Abgleichung höchstens einen Batch an Arbeit verliert — ein Neustart setzt über idempotentes Re-Upsert sicher bei der verbleibenden nicht synchronisierten Menge fort. Die Löschung von vektor-only Überschuss (Punkte ohne wiederhergestellte SQLite-Zeile) läuft synchron als Teil der Drift-/Überschuss-Prüfung selbst, in begrenzten Batches; ein Batch, dessen Löschung fehlschlägt, hält `vector_reconciliation` degradiert mit der verbleibenden Anzahl, statt fälschlich als gesund über unbereinigte Waisen-Arbeit gemeldet zu werden.

### HTTP-Absicherung

- `/health/live` und `/health/ready` sind absichtlich unauthentifiziert für Probe-Kompatibilität; der vollständige Diagnose-Snapshot `/health` erfordert dieselbe Bearer-Auth wie jede andere Route. Siehe [Gesundheitszustand & Metriken](#gesundheitszustand--metriken).
- Rate Limiting verwendet die vertrauenswürdige Anfragen-Identität (IP) und ignoriert `x-client-id` für die Durchsetzung.
- Die `client_id` in Audit-/Anfrageprotokollen wird ebenso von der vertrauenswürdigen Anfragen-Identität (`req.ip`) abgeleitet, niemals vom vom Aufrufer angegebenen `x-client-id`-Header — dieser Header wird nur als nicht-maßgeblicher Debug-Hinweis akzeptiert und nie für die Audit-Spur vertraut.
- `memory://list` erzwingt `limit`-Grenzen von `1..100`; ungültige Werte geben `INVALID_INPUT` zurück.
- Jeder HTTP-Fehlerpfad — ein Route-Handler, der wirft oder ablehnt, ein fehlerhafter JSON-Anfragetext, ein fehlerhaftes `?uri=` bei `GET /resource` — liefert die strukturierte `{error:{code,message,retryable}}`-Hülle zurück. Kein Stack-Trace und keine HTML-Fehlerseite verlässt jemals den Prozess, unabhängig von `NODE_ENV`; eine abschließende Express-Fehler-Middleware fängt alles ab, was eine Route nicht selbst behandelt, und unerwartete Fehler werden weiterhin serverseitig protokolliert (nur nicht in die Antwort übernommen).
- Antworten deaktivieren den `X-Powered-By`-Header und setzen `X-Content-Type-Options: nosniff`. Antworten werden gzip-komprimiert, wenn der Client `Accept-Encoding: gzip` sendet, außer bei `text/event-stream`, das niemals für die Komprimierung gepuffert wird.
- `transport.http.keep_alive_timeout_ms` / `headers_timeout_ms` / `request_timeout_ms` (Standard 65 s / 66 s / 300 s) ersetzen Nodes eigene Socket-Timeout-Standards, die für Keep-Alive hinter einem Reverse-Proxy zu kurz und gegenüber Slow-Loris-Angriffen zu nachsichtig sind. `headers_timeout_ms` muss größer als `keep_alive_timeout_ms` sein — die Konfigurationsvalidierung lehnt einen Wert ab, der dies nicht erfüllt. `request_timeout_ms` begrenzt nur den Empfang einer Anfrage und das Senden der Antwort und kann daher keinen laufenden Tool-Aufruf auf `POST /mcp` abbrechen.

### Ordnungsgemäßes Herunterfahren

Bei `SIGINT`/`SIGTERM` (beide Transporte) — und bei stdio, wenn der Client sein Ende der Pipe schließt — führt der Server Folgendes aus:

1. Sofortiges Schreiben aller unsauberen SQLite-Zustände auf die Festplatte.
2. Drainage aktiver Verbindungen: Schließen der Transports laufender MCP-Anfragen (HTTP) oder des MCP-`Server`/Transports (stdio).
3. Stoppen der geplanten Cleanup- und Distillation-Timer.
4. Schließen der SQLite-Verbindung (Checkpoint des Write-Ahead-Logs und erneutes Schreiben, falls während der Drainage etwas unsauber wurde).
5. Beenden mit Exit-Code `0`.

Ein zweites Signal während des Herunterfahrens wird ignoriert — die obige Sequenz läuft höchstens einmal. Wenn die Drainage nicht innerhalb von **10 Sekunden** abgeschlossen ist, protokolliert der Server ein `shutdown_timeout`-Ereignis, schreibt SQLite ein letztes Mal synchron und beendet sich mit Exit-Code `1`, damit Orchestratoren (Docker, systemd, Kubernetes) ein erzwungenes von einem sauberen Herunterfahren unterscheiden können. Dies begrenzt `docker stop`/Container-Neustart-Beendigungen auf ein vorhersehbares Zeitfenster, anstatt bis zu einem `SIGKILL` zu warten.

### Fail-Closed-Authentifizierung

- Nicht-Loopback-HTTP-Bindungen erfordern standardmäßig ein Bearer-Token.
- Wenn `BHGBRAIN_TOKEN` nicht gesetzt ist und der Host nicht Loopback ist, verweigert der Server den Start.
- Um unauthentifizierten externen Zugriff explizit zuzulassen, setzen Sie `security.allow_unauthenticated_http: true` in der Konfiguration. Beim Start wird eine deutlich sichtbare Warnung protokolliert.

### Degradierter Einbettungsmodus

- Wenn beim Start Anmeldedaten des Einbettungsanbieters fehlen, startet der Server im **Degraded-Modus** anstatt abzustürzen.
- Einbettungsabhängige Operationen (semantische Suche, Speicheraufnahme) geben bei der Anfrage `EMBEDDING_UNAVAILABLE` zurück.
- Volltextsuche und Kategorie-Lesezugriffe funktionieren im Degraded-Modus weiterhin.
- Health-Probes melden den Einbettungsstatus als `degraded`, ohne echte API-Aufrufe zu machen.
- Wenn ein Anbieter konfiguriert ist, ist dessen Embedding-Health-Probe eine **einmalige, begrenzte Anfrage** (unter Beachtung von `embedding.request_timeout_ms`) ohne Retry/Backoff — einheitlich für `openai` und `azure-foundry`. Die Probe umgeht den Circuit-Breaker und meldet einen Boolean; sie durchläuft nicht die produktive Retry-Schleife und spiegelt daher den aktuellen Anbieterstatus schnell wider, statt bei einem Ausfall mehrere Sekunden zu blockieren.

### MCP-Antwortverträge

- Tool-Aufruf-Antworten enthalten strukturierte JSON-Payloads.
- Fehlerantworten setzen `isError: true` im MCP-Protokoll für clientseitiges Routing.
- Parametrisierte Ressourcen (`memory://{id}`, `memory://inject/{hint}`, `category://{name}`, `collection://{name}`) werden als MCP-Ressource-Templates über `resources/templates/list` bereitgestellt.

### Suche und Paginierung

- **Sammlungs-Scoping:** Volltext- und Hybridsuche respektieren den vom Aufrufer angegebenen `collection`-Filter sowohl in semantischen als auch lexikalischen Kandidatensätzen.
- **Stabile Paginierung:** `memory://list` verwendet zusammengesetzte Cursor (`created_at|id`) für deterministische Sortierung. Zeilen mit demselben Zeitstempel werden nicht übersprungen oder über Seiten hinweg dupliziert.
- **Abhängigkeitsdarstellung:** Die semantische Suche gibt Qdrant-Fehler als explizite Fehler weiter, anstatt stillschweigend leere Ergebnisse zurückzugeben.

### Betriebliche Observability

- **Begrenzte Metriken:** Histogramm-Werte verwenden einen begrenzten Ringpuffer (letzte 1.000 Messungen).
- **Metrik-Semantik:** Histogramm-Metriken geben `_avg`- und `_count`-Suffixe aus.
- **Atomare Schreibvorgänge:** Datenbank- und Sicherungsdatei-Schreibvorgänge verwenden Schreiben-in-Temp-dann-Umbenennen, um abgebrochene Teildateien bei Abstürzen zu verhindern.
- **Verzögerter Flush:** Zugriffsmetadaten auf dem Lesepfad (Touch-Zähler) verwenden begrenztes asynchrones Batching (5-Sekunden-Fenster) anstelle von synchronen vollständigen Datenbank-Flushes pro Anfrage.
- **Speicherübergreifende Konsistenz:** SQLite-Updates werden rückgängig gemacht, wenn die entsprechende Qdrant-Operation fehlschlägt.

### T0-Revisionsverlauf

Wenn eine T0 (grundlegende) Erinnerung aktualisiert wird, wird die vorherige Version automatisch in die Tabelle `memory_revisions` gespeichert. Dies bietet einen append-only Audit-Trail für kritische Wissensänderungen. Die aktuelle Revision ist das, was Qdrant speichert; frühere Revisionen sind nur über Volltext durchsuchbar.

### Kompatibilität des Einbettungsmodells

Sammlungen sperren ihr Einbettungsmodell und ihre Dimensionen bei der Erstellung. Wenn Sie `embedding.model` oder `embedding.dimensions` in der Konfiguration ändern, werden neue Erinnerungen in vorhandenen Sammlungen mit einem `CONFLICT`-Fehler abgelehnt, bis Sie eine neue Sammlung erstellen. Dies verhindert das Mischen inkompatibler Einbettungsräume im selben Qdrant-Index.

**Anbieterspezifische Hinweise:**
- **OpenAI**: Das Feld `embedding.model` gibt den OpenAI-Modellnamen an (z. B. `text-embedding-3-small`).
- **Azure Foundry**: Das Feld `embedding.model` gibt den Azure-Deployment-Namen an. `embedding.dimensions` muss mit den für dieses Deployment konfigurierten Ausgabedimensionen übereinstimmen.

Stellen Sie sicher, dass `embedding.provider` entsprechend auf `"openai"` oder `"azure-foundry"` gesetzt ist.

**Unterstützte Modelle und Fail-Fast-Validierung:** `embedding.model` wird beim Start gegen eine feste Menge unterstützter Modelle validiert — `text-embedding-ada-002` (feste 1536 Dimensionen), `text-embedding-3-small` (bis zu 1536 Dimensionen), `text-embedding-3-large` (bis zu 3072 Dimensionen) — für beide Anbieter. Ein nicht unterstütztes Modell oder `dimensions` außerhalb der Obergrenze des gewählten Modells lässt die Konfigurationsvalidierung fehlschlagen, bevor der Server startet, mit einer Fehlermeldung, die das konfigurierte Modell nennt und die unterstützte Menge auflistet. Bei Azure muss der in `embedding.model` konfigurierte Deployment-Name einer dieser unterstützten Modellfamilien entsprechen; Deployments, die nach nicht unterstützten Modellen benannt sind, starten nicht. Dies ersetzt das bisherige stillschweigende Verhalten, bei dem ein nicht erkanntes Modell Vektoren mit falscher Dimensionalität gegenüber der Qdrant-Sammlung erzeugen konnte.

**Migrationsleitfaden:**
- Verwenden Sie einen Canary-Namensraum oder eine Canary-Collection, bevor Sie den Produktionsverkehr auf Azure umstellen.
- Ein Rollback erfolgt durch Zurücksetzen von `embedding.provider` auf `"openai"` und einen Neustart von BHGBrain.
- Verwenden Sie eine bestehende Collection nur weiter, wenn Modellfamilie und konfigurierte Dimensionen kompatibel bleiben; erstellen Sie andernfalls eine neue Collection, um das Mischen von Einbettungsräumen zu vermeiden.

### stdio-Log-Routing

Im stdio-Transportmodus (`--stdio`) werden strukturierte Pino-Logs nach **stderr** statt nach stdout geschrieben. Dies ist für die Korrektheit des MCP-Protokolls nicht verhandelbar: Das MCP-SDK verwendet stdout ausschließlich für das JSON-RPC-Framing. Jede Nicht-JSON-Ausgabe auf stdout (etwa Log-Zeilen) würde dazu führen, dass MCP-Clients den Initialisierungs-Handshake fehlschlagen lassen.

- Im HTTP-Modus schreiben Logs weiterhin normal nach stdout.
- Die Funktion `createLogger()` akzeptiert einen optionalen `destination`-Stream; `index.ts` übergibt `process.stderr`, wenn `isStdio` erkannt wird.
- Um stdio-Modus-Logs in eine Datei umzuleiten: `node dist/index.js --stdio 2>bhgbrain.log`

### Geheimnis-Erkennung

Die Schreibpipeline lehnt alle Inhalte ab, die Mustern für API-Schlüssel, Datenbank-Anmeldedaten, Private Keys und gängige Geheimnis-Formate entsprechen. Dies ist ein Sicherheitsnetz – verwenden Sie BHGBrain niemals als Geheimnisstore.

### Stufenbeförderung erreicht T0 nicht

Die automatische Beförderung über die Zugriffsanzahl kann `T3 → T2` und `T2 → T1` befördern, aber **niemals zu T0**. Die T0-Zuweisung erfordert explizite Absicht: Entweder `retention_tier: "T0"` im `remember`-Aufruf übergeben oder die Erinnerung an eine Kategorie binden. Dies stellt sicher, dass grundlegende Erinnerungen immer bewusst designiert werden.
