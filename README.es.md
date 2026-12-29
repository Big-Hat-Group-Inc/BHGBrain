# BHGBrain

Memoria persistente respaldada por vectores para clientes MCP (Claude, Codex, OpenClaw, etc.).

BHGBrain almacena memorias en SQLite (metadatos + búsqueda de texto completo) y Qdrant (vectores semánticos), exponiéndolas a través del Model Context Protocol (MCP) vía stdio, más una API REST sobre HTTP. Está diseñado para dar a los agentes de IA un segundo cerebro duradero y consultable que persiste entre sesiones — con gestión completa del ciclo de vida, deduplicación automática, retención por niveles y búsqueda híbrida.

---

## Tabla de Contenidos

1. [Descripción General y Arquitectura](#descripción-general-y-arquitectura)
2. [Requisitos Previos](#requisitos-previos)
3. [Configuración de Qdrant](#configuración-de-qdrant)
4. [Instalación](#instalación)
5. [Configuración](#configuración)
6. [Variables de Entorno](#variables-de-entorno)
7. [Ejecución del Servidor](#ejecución-del-servidor)
8. [Configuración del Cliente MCP](#configuración-del-cliente-mcp)
9. [Memoria Multi-Dispositivo](#memoria-multi-dispositivo)
   - [Cómo Funciona](#cómo-funciona)
   - [Resolución de Identidad de Dispositivo](#resolución-de-identidad-de-dispositivo)
   - [Qdrant Compartido, SQLite Local](#qdrant-compartido-sqlite-local)
   - [Reparación y Recuperación](#reparación-y-recuperación)
   - [Migración de Modelo de Embedding](#migración-de-modelo-de-embedding)
10. [Gestión de Memorias](#gestión-de-memorias)
    - [Modelo de Datos de Memoria](#modelo-de-datos-de-memoria)
    - [Tipos de Memoria](#tipos-de-memoria)
    - [Namespaces y Colecciones](#namespaces-y-colecciones)
    - [Niveles de Retención](#niveles-de-retención)
    - [Ciclo de Vida por Nivel — Asignación, Promoción, Ventana Deslizante](#ciclo-de-vida-por-nivel--asignación-promoción-ventana-deslizante)
    - [Deduplicación](#deduplicación)
    - [Etiquetado Automático](#etiquetado-automático)
    - [Procedencia del Contenido](#procedencia-del-contenido)
    - [Normalización de Contenido](#normalización-de-contenido)
    - [Puntuación de Importancia](#puntuación-de-importancia)
    - [Categorías — Slots de Política Persistente](#categorías--slots-de-política-persistente)
    - [Decaimiento, Limpieza y Archivado](#decaimiento-limpieza-y-archivado)
    - [Destilación de Memoria](#destilación-de-memoria)
    - [Advertencias de Expiración Anticipada](#advertencias-de-expiración-anticipada)
    - [Límites de Recursos y Presupuestos de Capacidad](#límites-de-recursos-y-presupuestos-de-capacidad)
11. [Búsqueda](#búsqueda)
    - [Búsqueda Semántica](#búsqueda-semántica)
    - [Búsqueda de Texto Completo](#búsqueda-de-texto-completo)
    - [Búsqueda Híbrida](#búsqueda-híbrida)
    - [Recall vs Search — Diferencias](#recall-vs-search--diferencias)
    - [Filtrado](#filtrado)
    - [Umbrales de Puntuación y Bonificaciones por Nivel](#umbrales-de-puntuación-y-bonificaciones-por-nivel)
12. [Copia de Seguridad y Restauración](#copia-de-seguridad-y-restauración)
13. [Salud y Métricas](#salud-y-métricas)
14. [Seguridad](#seguridad)
15. [Recursos MCP](#recursos-mcp)
16. [Prompts MCP](#prompts-mcp)
17. [Incorporación](#incorporación)
18. [Referencia de la CLI](#referencia-de-la-cli)
19. [Referencia de Herramientas MCP](#referencia-de-herramientas-mcp)
20. [Docker](#docker)
21. [Actualización](#actualización)
22. [Notas de Comportamiento](#notas-de-comportamiento)

---

## Descripción General y Arquitectura

BHGBrain es un servidor de memoria persistente construido sobre el Model Context Protocol. Almacena todo lo que los agentes de IA aprenden, deciden y observan a lo largo de las sesiones — y luego pone ese conocimiento a disposición mediante recall semántico, búsqueda de texto completo y contexto inyectado.

### Arquitectura de Doble Almacén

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

- **SQLite** (vía el `DatabaseSync` nativo de `node:sqlite`, con journaling WAL y durabilidad a nivel de confirmación) es el **sistema de registro** para todos los metadatos de memoria, índice de búsqueda de texto completo, categorías, historial de auditoría, historial de revisiones y registros de archivo.
- **Qdrant** almacena embeddings de vectores semánticos para búsqueda por similitud. Qdrant siempre se escribe después de que SQLite tiene éxito; los fallos se rastrean mediante el indicador `vector_synced` y se exponen en el endpoint de salud.
- **OpenAI text-embedding-3-small** (por defecto, configurable) genera embeddings de 1536 dimensiones para cada memoria.
- Las **escrituras atómicas** garantizan que los archivos de base de datos nunca se escriban parcialmente — todas las E/S de disco utilizan escritura-en-temporal-luego-renombrar.
- El **volcado diferido** agrupa las actualizaciones de metadatos de acceso (hasta 5 segundos) para evitar volcados de base de datos por solicitud en rutas de lectura intensiva.

---

## Requisitos Previos

| Requisito | Versión | Notas |
|---|---|---|
| Node.js | ≥ 22.0.0 | Se recomienda LTS |
| Qdrant | ≥ 1.10 | Debe estar en ejecución antes de iniciar BHGBrain. El cliente incluido (`@qdrant/js-client-rest` `~1.19.0`) llama a la API `query` introducida en Qdrant 1.10; los servidores más antiguos fallarán en la búsqueda semántica. |
| Clave API de OpenAI | — | Para embeddings (`text-embedding-3-small` por defecto). El servidor inicia en modo degradado si no está presente. |

---

## Configuración de Qdrant

BHGBrain **requiere una instancia externa de Qdrant**. Incluso en el modo `embedded` predeterminado, el servidor se conecta a `http://localhost:6333` — no hay ningún binario de Qdrant incluido. Debes ejecutarlo tú mismo.

### Opción A: Docker (recomendado)

```bash
# Solo loopback: Qdrant no tiene autenticación propia, por lo que enlazar a
# todas las interfaces (-p 6333:6333) expondría sus vectores/payloads
# almacenados a toda la LAN. Amplíe solo detrás de su propio proxy inverso o
# firewall autenticado.
docker run -d \
  --name qdrant \
  --restart unless-stopped \
  -p 127.0.0.1:6333:6333 \
  -v qdrant_storage:/qdrant/storage \
  qdrant/qdrant
```

Verificar que está en ejecución:

```bash
curl http://localhost:6333/health
# → {"title":"qdrant - vector search engine","version":"..."}
```

### Opción B: Docker Compose

```yaml
services:
  qdrant:
    image: qdrant/qdrant
    restart: unless-stopped
    # Solo loopback: Qdrant no tiene autenticación propia, por lo que enlazar a
    # todas las interfaces expondría sus vectores/payloads almacenados a toda
    # la LAN. Amplíe solo detrás de su propio proxy inverso o firewall
    # autenticado.
    ports:
      - "127.0.0.1:6333:6333"
    volumes:
      - qdrant_storage:/qdrant/storage

volumes:
  qdrant_storage:
```

### Opción C: Binario nativo

Descarga desde [https://github.com/qdrant/qdrant/releases](https://github.com/qdrant/qdrant/releases) y ejecuta:

```bash
./qdrant
```

### Opción D: Qdrant Cloud (modo externo)

Establece `qdrant.mode` en `external` en tu configuración y apunta `external_url` a la URL de tu clúster en la nube. Establece `qdrant.api_key_env` con el nombre de la variable de entorno que contiene tu clave API de Qdrant.

```jsonc
{
  "qdrant": {
    "mode": "external",
    "external_url": "https://your-cluster.cloud.qdrant.io",
    "api_key_env": "QDRANT_API_KEY"
  }
}
```

Para Azure, `embedding.model` es el nombre del despliegue que se envía a la API, no la etiqueta pública de la familia de modelos. Por defecto, las credenciales de Azure se cargan una sola vez al iniciar desde `AZURE_FOUNDRY_API_KEY`; rotar ese secreto requiere reiniciar el proceso o recargar la configuración explícitamente. Como alternativa, puedes poner `embedding.azure.auth` en `"entra"` para llamar a Foundry con un token de Microsoft Entra de una identidad administrada (managed identity) — entonces no se almacena ni se lee ninguna clave API (ver [Azure Entra ID (identidad administrada)](#azure-entra-id-identidad-administrada) más abajo).

`embedding.model` DEBE ser uno de los modelos admitidos — `text-embedding-ada-002`, `text-embedding-3-small` o `text-embedding-3-large` — tanto para `openai` como para `azure-foundry`. Esto se valida al iniciar: un modelo no admitido o mal escrito (o, en el caso de Azure, un nombre de despliegue que no corresponde a ninguna familia de modelos admitida) hace fallar la validación de configuración de inmediato, con un error que lista los modelos admitidos, en lugar de arrancar y producir silenciosamente vectores con la dimensión incorrecta.

> **¿Aprovisionando desde cero?** Los scripts de PowerShell en [`scripts/azure/`](./scripts/azure/README.md) crean un recurso de Azure AI Foundry / Azure OpenAI, despliegan un modelo de embedding (con el nombre de despliegue igual al nombre del modelo, como se requiere) y configuran el `config.json` de BHGBrain más `AZURE_FOUNDRY_API_KEY` por ti — partiendo de nada más que una suscripción de Azure.

---

## Instalación

```bash
git clone https://github.com/Big-Hat-Group-Inc/BHGBrain.git
cd BHGBrain
npm install
npm run build
```

Para instalar globalmente como CLI:

```bash
npm install -g .
bhgbrain --help
```

---

## Configuración

BHGBrain resuelve su archivo de configuración en este orden:

1. **`--config=<ruta>`**, cuando se pasa al servidor (`node dist/index.js --config=/ruta/a/config.json`).
2. **`$BHGBRAIN_DATA_DIR/config.json`**, cuando la variable de entorno `BHGBRAIN_DATA_DIR` está definida — en Docker esta es **`/data/config.json`** (en el montaje bind del host de la [guía de VM de Azure](docs/deploy-azure-vm-tailscale.md), `/opt/bhgbrain/data/config.json`).
3. **Predeterminado de la plataforma**, cuando no se define ninguno:
   - **Windows:** `%LOCALAPPDATA%\BHGBrain\config.json`
   - **Linux/macOS:** `~/.bhgbrain/config.json`

El archivo se crea automáticamente en el primer arranque con todos los valores predeterminados aplicados. Edítalo para personalizar el comportamiento y reinicia el proceso: el servidor y la CLI leen el mismo archivo en el que escriben, por lo que en un contenedor (o dondequiera que `BHGBRAIN_DATA_DIR` esté definida) las ediciones a `$BHGBRAIN_DATA_DIR/config.json` surten efecto al reiniciar. Cuando se usa `--config=<ruta>`, el servidor nunca escribe un segundo `config.json` en el directorio de datos; si ese archivo está en un montaje de solo lectura, la resolución de `device.id` permanece en memoria y el arranque registra `config_write_skipped`.

Para comprobar qué archivo cargó un servidor en ejecución y qué ajustes de embeddings surtieron efecto, inspecciona el evento de log `startup` (`config_path`, `embedding_provider`, `embedding_model`, `embedding_dimensions`):

```bash
docker compose logs bhgbrain | grep '"event":"startup"'
```

### Referencia Completa de Configuración

```jsonc
{
  // Directorio de datos (ruta absoluta). Por defecto, ubicación apropiada para la plataforma.
  "data_dir": null,

  // Identidad de dispositivo para configuraciones multi-dispositivo (ver sección Memoria Multi-Dispositivo)
  "device": {
    // Identificador estable de dispositivo. Auto-generado desde el hostname si se omite.
    // Patrón: ^[a-zA-Z0-9._-]{1,64}$
    // También puede establecerse vía la variable de entorno BHGBRAIN_DEVICE_ID.
    "id": null
  },

  // Frontera compartida de solicitudes chat/embedding compatible con OpenAI: una
  // URL base y un esquema de reintentos por los que pasa cada función migrada
  // (extracción, reranking, resumen, expansión de consultas, detección de
  // contradicciones, distillation y embeddings de OpenAI — los embeddings de
  // Azure conservan su endpoint derivado por recurso) en lugar de que cada
  // función codifique por su cuenta "https://api.openai.com/v1" y su propia
  // lógica de reintentos. Apunte base_url a una puerta de enlace compatible
  // con OpenAI validada para enrutar todas esas funciones a la vez. Vea
  // "Outbound AI Request Policy" más abajo.
  "llm": {
    "base_url": "https://api.openai.com/v1",
    // Autenticación de todas las funciones de chat contra base_url:
    // "api-key" (por defecto) — cada función resuelve su propia variable de
    //   entorno de clave API exactamente como se documenta en "Variables de
    //   entorno".
    // "entra" — cada función de chat envía en su lugar un token de Microsoft
    //   Entra de la identidad administrada; las variables de clave por
    //   función no se leen. base_url debe apuntar entonces al endpoint
    //   /openai/v1 de un recurso Foundry, y el modelo de cada función
    //   activada debe ser un nombre de despliegue. Ver la sección "entra" y
    //   "Azure Entra ID (identidad administrada)" más abajo.
    "auth": "api-key",
    "retry": {
      "max_attempts": 3,
      "backoff_ms": 200,
      // Limita tanto la envolvente de retroceso exponencial como la
      // indicación Retry-After de un proveedor.
      "max_backoff_ms": 2000
    }
  },

  // Autenticación con Microsoft Entra (identidad administrada) para Azure AI
  // Foundry — se usa cuando embedding.azure.auth o llm.auth es "entra". En ese
  // modo no se almacena ni se lee ninguna clave API.
  "entra": {
    // Scope solicitado al proveedor de tokens de la identidad administrada. El
    // valor por defecto se confirmó contra el endpoint
    // <recurso>.openai.azure.com (la guía sin claves de Microsoft nombra
    // https://ai.azure.com/.default, que corresponde a endpoints de inferencia
    // con ámbito de proyecto de Foundry, no a este).
    "scope": "https://cognitiveservices.azure.com/.default",
    // Client ID de una identidad administrada asignada por el usuario; null
    // (por defecto) usa la identidad asignada por el sistema.
    "client_id": null
  },

  // Configuración del proveedor de embeddings
  "embedding": {
    // Proveedor: "openai" o "azure-foundry"
    "provider": "openai",
    // Nombre del modelo (para OpenAI) o nombre del despliegue de Azure (para Azure).
    // Debe ser uno de los modelos admitidos: "text-embedding-ada-002",
    // "text-embedding-3-small", "text-embedding-3-large". Un valor no admitido
    // hace fallar la validación de configuración al iniciar, para cualquiera de los dos proveedores.
    "model": "text-embedding-3-small",
    // Nombre de la variable de entorno que contiene la clave API de OpenAI (ignorado para Azure)
    "api_key_env": "OPENAI_API_KEY",
    // Dimensiones vectoriales producidas por el modelo. Debe coincidir con la salida del modelo.
    // IMPORTANTE: Cambiar esto después de crear colecciones requiere recrearlas.
    "dimensions": 1536,
    // Tiempo de espera de la solicitud en milisegundos
    "request_timeout_ms": 30000,
    // Número máximo de entradas por solicitud de embedding (umbral de
    // fragmentación). Se aplica a ambos proveedores — cada solicitud de
    // embedding (incluido OpenAI) se divide en lotes de como máximo este
    // tamaño y se reensambla en orden.
    "max_batch_inputs": 2048,
    // Configuración de reintentos para fallos transitorios
    "retry": {
      "max_attempts": 3,
      "backoff_ms": 1000,
      // Limita la envolvente de retroceso exponencial, igual que llm.retry.max_backoff_ms arriba.
      "max_backoff_ms": 10000
    },
    // Cada vector se marca con una identidad cualificada por proveedor
    // (`<provider>/<model>@<dimensions>`) en el momento de la escritura. Si la
    // identidad esperada registrada por el almacén (adoptada en la primera
    // escritura tras el arranque) difiere de esta configuración — p. ej. tras
    // cambiar de proveedor o modelo — el componente de salud `embedding` se
    // degrada y, mientras este flag sea true, las escrituras que producen
    // vectores se rechazan con un error que nombra el modo re-embed de la
    // herramienta `repair`. Establézcalo en false solo si desea que las
    // escrituras mezclen espacios de embedding intencionadamente. Ver
    // "Migración de Modelo de Embedding" más abajo.
    "refuse_writes_on_model_mismatch": true,
    // Configuración específica de Azure (requerida cuando provider = "azure-foundry")
    "azure": {
      // Nombre del recurso de Azure usado para construir la URL del endpoint
      "resource_name": "my-foundry-resource",
      // Nombre de la variable de entorno que contiene la clave API de Azure
      // (no se lee cuando auth es "entra")
      "api_key_env": "AZURE_FOUNDRY_API_KEY",
      // Modo de credencial: "api-key" (por defecto) envía el encabezado
      // api-key; "entra" envía en su lugar un token Bearer de la identidad
      // administrada, sin necesitar ninguna clave API. Ver la sección
      // "entra" más arriba.
      "auth": "api-key"
    }
  },

  // Configuración de conexión a Qdrant
  "qdrant": {
    // "embedded" = conectarse a localhost:6333
    // "external" = conectarse a external_url (Qdrant Cloud, instancia remota, etc.)
    "mode": "embedded",
    // Solo se usa para el modo embedded (actualmente sin uso — Qdrant debe iniciarse externamente)
    "embedded_path": "./qdrant",
    // URL externa de Qdrant (se usa cuando mode = "external")
    "external_url": null,
    // Nombre de la variable de entorno que contiene la clave API de Qdrant (se usa cuando mode = "external")
    "api_key_env": null,
    // Plazo del lado del cliente (basado en AbortController) para cada
    // operación de Qdrant en la ruta de solicitud, de limpieza, de escaneo y
    // administrativa — todas enrutadas a través del circuit breaker
    // compartido. El propio valor por defecto del cliente subyacente es de
    // 300000 ms.
    "operation_timeout_ms": 10000,
    // Plazo separado, deliberadamente más corto, usado solo por la sonda de
    // salud (su propia instancia de cliente dedicada, nunca enrutada a
    // través del circuit breaker). No debe superar operation_timeout_ms.
    "health_timeout_ms": 3000,
    // Límites para el fan-out de una consulta search/recall sin colección
    // (a nivel de namespace) sobre todas las colecciones del namespace.
    "fanout": {
      // Las colecciones objetivo por encima de este número se truncan de
      // forma determinista.
      "max_collections": 25,
      // Cuántas de esas colecciones objetivo se consultan simultáneamente.
      "concurrency": 5,
      // Límite de resultados por colección aplicado solo mientras se abre
      // realmente en abanico (más de un objetivo); una búsqueda con
      // `collection` explícita siempre usa el `limit` completo del llamante.
      "per_target_limit": 50
    }
  },

  // Configuración de transporte
  "transport": {
    "http": {
      // Habilitar transporte HTTP
      "enabled": true,
      // Host al que enlazarse. Usa 127.0.0.1 solo para loopback (por defecto, seguro).
      // Los enlaces no-loopback requieren que BHGBRAIN_TOKEN esté configurado (o allow_unauthenticated_http).
      "host": "127.0.0.1",
      // Puerto en el que escuchar
      "port": 3721,
      // Nombre de la variable de entorno que contiene el bearer token para autenticación HTTP
      "bearer_token_env": "BHGBRAIN_TOKEN",
      // Timeouts de socket aplicados al http.Server subyacente (ms). Los valores por
      // defecto son seguros para proxies: keep-alive por encima del timeout de
      // inactividad de 60s habitual en un proxy inverso, y headers timeout por encima
      // de ese (Node requiere headers_timeout_ms > keep_alive_timeout_ms para evitar
      // condiciones de carrera ECONNRESET — la validación de configuración rechaza un
      // valor que no cumpla esto).
      "keep_alive_timeout_ms": 65000,
      "headers_timeout_ms": 66000,
      // Tiempo permitido para recibir completamente una solicitud y enviar la
      // respuesta; no interrumpe una llamada a herramienta en curso en
      // POST /mcp.
      "request_timeout_ms": 300000
      // El antiguo bloque "mcp_session" (idle_timeout_ms / max_sessions /
      // sweep_interval_ms) se eliminó junto con la maquinaria de sesiones MCP
      // HTTP. Un archivo de configuración que todavía lo contiene carga sin
      // problema: el bloque se ignora, y el servidor registra exactamente un
      // evento config_deprecated al arrancar si algún valor difería de su
      // antiguo valor por defecto.
    },
    "stdio": {
      // Habilitar transporte MCP stdio
      "enabled": true
    }
  },

  // Valores predeterminados aplicados cuando los llamadores no los especifican
  "defaults": {
    // Namespace predeterminado para todas las operaciones
    "namespace": "global",
    // Colección predeterminada para todas las operaciones
    "collection": "general",
    // Límite de resultados predeterminado para operaciones de recall
    "recall_limit": 5,
    // Puntuación mínima de similitud semántica predeterminada (0-1) para recall
    "min_score": 0.6,
    // Número máximo de memorias incluidas en el payload de auto-inject
    "auto_inject_limit": 10,
    // Número máximo de caracteres en los payloads de respuesta de herramientas
    "max_response_chars": 50000,
    // Límite por namespace de memorias con pinned: true (ver la
    // documentación de remember/tag y memory://inject)
    "pin_limit_per_namespace": 20
  },

  // Retención de archivos de copia de seguridad (distinta de la `retention` de memorias, abajo)
  "backup": {
    "retention": {
      // Mantener como máximo tantas copias de seguridad; las más antiguas por
      // encima de este número se eliminan tras cada `backup create` exitoso. null desactiva este límite.
      "max_count": 30,
      // Eliminar copias de seguridad con más de este número de días, sin importar el recuento.
      // null desactiva este límite.
      "max_age_days": 90
    }
  },

  // Configuración de retención y ciclo de vida de memorias
  "retention": {
    // Días sin acceso tras los cuales una memoria se convierte en candidata a obsolescencia
    "decay_after_days": 180,
    // Tamaño máximo de la base de datos SQLite en gigabytes antes de que el estado de salud informe degradado
    "max_db_size_gb": 2,
    // Número máximo total de memorias antes de que el estado de salud informe sobrecapacidad
    "max_memories": 500000,
    // Porcentaje de max_memories en el que el estado de salud informa degradado
    "warn_at_percent": 80,

    // TTL por nivel en días (null = nunca expira)
    "tier_ttl": {
      "T0": null,    // Fundacional: nunca expira
      "T1": 365,     // Institucional: 1 año sin acceso
      "T2": 90,      // Operacional: 90 días sin acceso
      "T3": 30       // Transitorio: 30 días sin acceso
    },

    // Presupuestos de capacidad por nivel (null = ilimitado)
    "tier_budgets": {
      "T0": null,      // Sin límite en el conocimiento fundacional
      "T1": 100000,    // 100k memorias institucionales
      "T2": 200000,    // 200k memorias operacionales
      "T3": 200000     // 200k memorias transitorias
    },

    // Umbral de recuento de accesos para auto-promover una memoria un nivel
    "auto_promote_access_threshold": 5,

    // Cuando es true, cada acceso restablece el reloj de TTL (ventana deslizante)
    "sliding_window_enabled": true,

    // Cuando es true, las memorias expiradas se escriben en la tabla de archivo antes de eliminarlas
    "archive_before_delete": true,

    // Horario cron para el trabajo de limpieza en segundo plano (por defecto: 2am UTC diariamente)
    "cleanup_schedule": "0 2 * * *",

    // Cuando es true, el proceso del servidor ejecuta `cleanup_schedule` automáticamente
    // mediante un planificador interno (mismo camino de ejecución que `bhgbrain gc`).
    // Ponlo en false para depender solo de ejecuciones manuales de `bhgbrain gc` o de
    // un disparador cron externo.
    "scheduled_cleanup_enabled": true,

    // Días antes de la expiración en los que las memorias se marcan como expiring_soon
    "pre_expiry_warning_days": 7,

    // Umbral de compactación de segmentos de Qdrant (compactar cuando esta fracción de un segmento está eliminada)
    "compaction_deleted_threshold": 0.10,

    // Límites para las dos tablas de historial de solo inserción (audit_log,
    // memory_revisions), aplicados por la misma limpieza programada
    // (bhgbrain gc / scheduled_cleanup_enabled) que ejecuta el resto de la
    // retención anterior. `null` desactiva la poda correspondiente (el
    // comportamiento previo de "conservar para siempre"). audit_log_max_entries
    // conserva las N filas más recientes por marca de tiempo;
    // revisions_per_memory_max conserva las N revisiones más altas por
    // memoria. Los valores por defecto son generosos — un almacén debe ser
    // realmente longevo antes de que cualquiera de las dos pode una fila. Una
    // ejecución en seco (`bhgbrain gc --dry-run`) nunca poda.
    "audit_log_max_entries": 50000,
    "revisions_per_memory_max": 20,

    // Destilación de memoria programada: agrupa memorias episódicas T2/T3
    // relacionadas y aún activas, y consolida cada clúster calificado en una
    // memoria semántica T1 duradera mediante una llamada LLM, archivando las
    // fuentes con su linaje (ver "Destilación de Memoria" más abajo).
    // Desactivada por defecto y sin efecto sin una clave API de extracción
    // configurada.
    "distillation": {
      // Interruptor principal. false (por defecto): el planificador nunca se
      // inicia, y `bhgbrain distill` omite cada clúster (no_key) a menos que
      // haya una clave API de extracción configurada.
      "enabled": false,

      // Expresión cron para el trabajo de destilación en segundo plano (UTC).
      // Por defecto, una hora después de cleanup_schedule, para que un
      // almacén recién archivado por GC no esté también en destilación al
      // mismo tiempo.
      "schedule": "0 3 * * *",

      // Umbral de similitud coseno a partir del cual dos memorias episódicas
      // T2/T3 se agrupan en el mismo clúster. Deliberadamente conservador —
      // una fusión incorrecta no es reversible una vez archivadas las fuentes.
      "similarity_threshold": 0.85,

      // Un clúster más pequeño que este valor se deja intacto (señal demasiado débil).
      "min_cluster_size": 3,

      // Un clúster más grande que este valor se divide de forma determinista
      // en bloques de este tamaño, en vez de destilarse como uno solo.
      "max_cluster_size": 20,

      // Límite superior de clústeres destilados (llamadas LLM) por ejecución programada.
      "max_clusters_per_run": 10,

      // Tiempo de espera para la llamada LLM de distillation por clúster,
      // aplicado mediante el AbortController del ejecutor de solicitudes
      // compartido (ver "Outbound AI Request Policy" más abajo). Mayor que
      // los valores por defecto de los modelos económicos
      // (pipeline.extraction_timeout_ms/summarization_timeout_ms), ya que un
      // prompt de distillation agrupa el contenido de todo un clúster.
      // Limita la latencia en el peor caso de las llamadas por clúster de
      // una ejecución programada.
      "llm_timeout_ms": 10000
    }
  },

  // Configuración de deduplicación
  "deduplication": {
    // Habilitar deduplicación semántica al escribir
    "enabled": true,
    // Umbral de similitud coseno por encima del cual el nuevo contenido se considera una ACTUALIZACIÓN del existente.
    // Los ajustes específicos por nivel se aplican además de esto (ver sección de Deduplicación más adelante).
    "similarity_threshold": 0.92,
    // Cuántos de los 10 candidatos de similitud recuperados evalúa el clasificador
    // para corroboración (1-10; NOOP/DELETE/UPDATE directo siempre usan solo el más cercano).
    "candidate_window": 5,
    // Interruptor independiente para la ruta de corroboración descrita abajo; false
    // restaura la clasificación previa al ensanchado (solo el candidato único),
    // sin importar los otros tres valores aquí.
    "corroboration_enabled": true,
    // Número mínimo de candidatos de la ventana (incluido el más cercano) que deben
    // puntuar dentro de corroboration_margin del umbral de actualización para escalar ADD a UPDATE.
    "corroboration_count": 2,
    // Cuán por debajo del umbral de actualización puede puntuar un candidato y aun así
    // contar para la corroboración.
    "corroboration_margin": 0.03
  },

  // Configuración de búsqueda
  "search": {
    // Los resultados activos usan el límite del llamador. Cuando
    // include_archived es true, los resúmenes archivados coincidentes se
    // añaden bajo este límite independiente.
    "archive_result_limit": 5,
    // Pesos usados para Reciprocal Rank Fusion (RRF) en modo híbrido
    // Deben sumar 1.0
    "hybrid_weights": {
      "semantic": 0.7,
      "fulltext": 0.3
    },
    // Ranking compuesto: ordena los resultados por relevancia x un prior
    // derivado de la importancia, la frecuencia de acceso y la decadencia por
    // antigüedad según el nivel (ver "Ranking Compuesto" más abajo).
    // enabled: false restaura el orden por relevancia pura.
    "ranking": {
      "enabled": true,
      "w_importance": 0.3,
      "w_access": 0.2,
      "access_norm": 50,
      // Tasa de decadencia exponencial diaria por nivel de retención. T0 es 0 (nunca decae).
      "decay_per_day": {
        "T0": 0,
        "T1": 0.002,
        "T2": 0.008,
        "T3": 0.02
      }
    },
    // Etapa opcional de rerank con LLM, solo para `recall` (ver "Rerank" más
    // abajo). Deshabilitada por defecto: cuando está activa, envía la
    // consulta y el texto de cada candidato al LLM configurado para obtener
    // un juicio de relevancia, reemplazando `score` (nunca `semantic_score`,
    // por lo que el filtrado por min_score no se ve afectado) para los
    // candidatos puntuados. Requiere su propia BHGBRAIN_RERANK_API_KEY.
    "rerank": {
      "enabled": false,
      "provider": "openai",
      // Cuántos de los candidatos ya rankeados de `recall` se envían al LLM
      // por llamada. 1-50.
      "candidate_pool": 20,
      "model": "gpt-4o-mini",
      "model_env": "BHGBRAIN_RERANK_API_KEY",
      // Cualquier fallo (timeout, respuesta no 2xx, respuesta malformada)
      // degrada al orden previo al rerank en lugar de fallar la llamada a recall.
      "timeout_ms": 3000
    },
    // Reordenamiento por diversidad de Maximal Marginal Relevance, aplicado
    // después del ranking compuesto (ver "Reordenamiento por Diversidad MMR"
    // más abajo). enabled: false restaura exactamente el orden por
    // relevancia compuesta pura.
    "mmr": {
      "enabled": true,
      "lambda": 0.7,
      "candidate_pool_multiplier": 3,
      "candidate_pool_cap": 50
    },
    // Expansión de consultas múltiples: la búsqueda/recall semántica
    // incrusta y busca más de una representación de la consulta, fusionando
    // candidatos por id (gana el score más alto) antes del ranking (ver
    // "Expansión de Consultas Múltiples" más abajo).
    "query_expansion": {
      "enabled": true,
      // Límite superior del total de variantes buscadas (original +
      // sin-palabras-vacías + generadas por LLM), independiente de
      // llm_paraphrase.variant_count.
      "max_variants": 2,
      // Variante determinista sin modelo: la consulta sin palabras vacías
      // en inglés, buscada junto al original siempre que difiera y no esté
      // vacía.
      "keyword_stripped": true,
      // Generación de variantes opcional respaldada por modelo. Desactivada
      // por defecto: es la primera dependencia de chat LLM en el camino
      // en vivo y añade latencia/costo por llamada.
      "llm_paraphrase": {
        "enabled": false,
        // "paraphrase": reformula la consulta. "hyde": genera un pasaje de
        // respuesta hipotética y lo incrusta en su lugar (puede mejorar el
        // recall, a costa de posibles detalles alucinados — ver el README
        // más abajo).
        "mode": "paraphrase",
        "variant_count": 2,
        // Tiempo de espera de la solicitud de chat-completion; cualquier
        // fallo (tiempo agotado, respuesta no-2xx, clave faltante)
        // degrada silenciosamente a las variantes sin modelo de arriba.
        "timeout_ms": 3000
      }
    }
  },

  // Configuración de seguridad
  "security": {
    // Rechazar enlaces HTTP no-loopback por defecto (fail-closed)
    "require_loopback_http": true,
    // Permitir explícitamente HTTP externo sin autenticación (registra una advertencia de alta visibilidad)
    "allow_unauthenticated_http": false,
    // Exponer las acciones de operador (`repair` y `backup restore`) a llamadores MCP y REST.
    // false por defecto las reserva a la CLI; `backup create` y `backup list`
    // siguen disponibles vía MCP y REST en ambos casos.
    "expose_admin_tools": false,
    // Orígenes completos adicionales (scheme://host[:port]) aceptados en la cabecera Origin
    // junto a los orígenes loopback en todas las rutas (ver Verificación de Origin y Host).
    "allowed_origins": [],
    // Nombres de host adicionales (sin puerto) aceptados en la cabecera Host. Siempre se
    // exige junto a los nombres loopback cuando no hay token Bearer; con token solo se
    // exige si esta lista no está vacía (ver Verificación de Origin y Host).
    "allowed_hosts": [],
    // Redactar valores de tokens en logs estructurados
    "log_redaction": true,
    // Número máximo de solicitudes por minuto por IP de cliente para transporte HTTP
    "rate_limit_rpm": 100,
    // Capacidad máxima estricta del mapa de cubos del limitador de tasa (ver Límite de Tasa).
    "rate_limit_max_buckets": 10000,
    // Tamaño máximo del cuerpo de solicitudes HTTP en bytes
    "max_request_size_bytes": 1048576,
    // Configuración "trust proxy" de Express. false (predeterminado) = req.ip es el
    // peer de socket directo (preciso para loopback). Un entero positivo = confiar en
    // exactamente esa cantidad de saltos de proxy inverso (req.ip respeta
    // X-Forwarded-For desde la entrada más a la derecha no confiable). Un array de
    // strings = confiar solo en saltos que coincidan con esas IPs/subredes. El
    // booleano heredado true ("confiar en cada salto") ya no se acepta — ver
    // Confianza de Proxy.
    "trust_proxy": false
  },

  // Presupuesto del payload de auto-inject (para memory://inject y memory://inject/{hint})
  "auto_inject": {
    // Cantidad del presupuesto, interpretada según budget_unit más abajo
    "max_chars": 30000,
    // Presupuesto de tokens (null = ilimitado, se aplica el presupuesto de caracteres)
    "max_tokens": null,
    // Fracción del presupuesto reservada para la sección de memorias, para
    // que el contenido de categorías ya no pueda consumir todo el payload
    // antes de inyectar una sola memoria. 0 restaura el comportamiento
    // previo donde las categorías pueden usar todo el presupuesto.
    "memory_budget_fraction": 0.4,
    // 'chars' (predeterminado): max_chars es un presupuesto de caracteres,
    // sin cambios respecto a antes de esta opción. 'tokens': max_chars se
    // trata como un presupuesto de tokens estimado (caracteres/4, sin
    // dependencia de un tokenizador), escalando por 4 el presupuesto de
    // caracteres efectivo de cada sección.
    "budget_unit": "chars",
    // Supresión voraz de casi-duplicados dentro de la sección de memorias
    // seleccionada por hint: se omite un candidato cuya similitud con una
    // memoria ya seleccionada supere deduplication.similarity_threshold.
    // Las memorias fijadas (pinned) están exentas en ambas direcciones.
    "dedup_suppression": true,
    // Si las memorias fijadas se incluyen siempre en la sección de memorias
    // (ver defaults.pin_limit_per_namespace y el parámetro `pinned` de
    // remember/tag). false desactiva este paso por completo; el límite de
    // fijado se sigue aplicando al escribir independientemente de esto.
    "pinned_enabled": true
  },

  // Configuración de observabilidad
  "observability": {
    // Habilitar la recolección de métricas en proceso
    "metrics_enabled": false,
    // Usar logging JSON estructurado (vía pino)
    "structured_logging": true,
    // Nivel de log: "debug" | "info" | "warn" | "error"
    "log_level": "info"
  },

  // Configuración del pipeline de ingesta
  "pipeline": {
    // Habilita la extracción multi-candidato basada en LLM: divide contenido de
    // `remember` con múltiples hechos en memorias candidatas atómicas antes de
    // deduplicar/escribir. Por defecto false — opt-in deliberado, ya que
    // habilitarlo gasta una llamada LLM (coste + latencia) en cada `remember`
    // suficientemente largo. Cuando es false, o si no se resuelve ninguna clave
    // API, la extracción siempre emite exactamente un candidato (comportamiento actual).
    "extraction_enabled": false,
    // Modelo de chat-completions usado para la extracción
    "extraction_model": "gpt-4o-mini",
    // Nombre de la variable de entorno para la clave API del modelo de extracción; recurre a OPENAI_API_KEY
    "extraction_model_env": "BHGBRAIN_EXTRACTION_API_KEY",
    // El contenido más corto que esto (caracteres) omite la llamada LLM y va
    // directamente a la extracción de un solo candidato
    "extraction_min_chars": 120,
    // Los candidatos que superen este límite se descartan (no se fusionan), se registran y se cuentan
    "extraction_max_candidates": 6,
    // Tiempo de espera de la solicitud de extracción en milisegundos, forzado vía AbortController
    "extraction_timeout_ms": 4000,
    // Cuando es true, recurre a dedup por checksum + similitud de texto completo si el embedding no está disponible
    "fallback_to_threshold_dedup": true,
    // Habilita un nivel opcional de resumen basado en LLM: una llamada de
    // chat-completion económica produce el campo `summary` de la memoria en
    // lugar del resumidor extractivo gratuito e integrado. Por defecto false —
    // igual que la extracción, esto es una llamada externa nueva con
    // implicaciones de coste/latencia, opt-in deliberado. Cualquier fallo
    // (clave ausente, respuesta no-2xx, timeout, error de red) recurre al nivel
    // extractivo para esa escritura; el resumen nunca bloquea ni hace fallar
    // una llamada a `remember`/`revert`.
    "summarization_enabled": false,
    // Modelo de chat-completions usado para el resumen
    "summarization_model": "gpt-4o-mini",
    // Nombre de la variable de entorno para la clave API del modelo de resumen.
    // Por defecto la misma variable que extraction_model_env (ambas son
    // llamadas de modelo económico en la ruta de escritura contra la misma
    // cuenta de OpenAI) — apúntala a otra variable si quieres una clave separada.
    // Usa OPENAI_API_KEY como respaldo si no está definida, igual que extraction_model_env.
    "summarization_model_env": "BHGBRAIN_EXTRACTION_API_KEY",
    // Tiempo de espera de la solicitud de resumen en milisegundos, forzado vía AbortController
    "summarization_timeout_ms": 3000,
    // Etiquetado de contenido determinista y sin dependencias: deriva etiquetas
    // adicionales de tokens con forma de código, rutas de archivo, abreviaturas de
    // repositorio (owner/repo) y @menciones encontradas en el contenido
    // normalizado, y las une con cualquier etiqueta proporcionada por el
    // llamador. Sin llamadas a LLM, sin red. `false` restaura exactamente el
    // comportamiento previo a esta función. Ver "Etiquetado Automático" abajo.
    "auto_tag_enabled": true,
    // Límite superior de etiquetas auto-derivadas añadidas por memoria, aplicado
    // antes de fusionar con las etiquetas proporcionadas por el llamador y
    // recortar al límite de 20 etiquetas por memoria (el recorte siempre
    // prioriza las etiquetas proporcionadas por el llamador).
    "auto_tag_max_per_memory": 6
  },

  // Controla el nivel de calidad usado para generar el campo `summary` de cada
  // memoria. true (por defecto): un resumidor extractivo sin dependencias
  // puntúa cada frase del contenido por frecuencia de términos y elige la más
  // representativa (recurriendo además al nivel LLM anterior cuando
  // pipeline.summarization_enabled es true y responde correctamente). false: la
  // ruta más económica posible — summary es simplemente la primera línea del
  // contenido, truncada a 120 caracteres — sin importar pipeline.summarization_enabled.
  "auto_summarize": true
}
```

### Azure Entra ID (identidad administrada)

BHGBrain puede llamar a Azure AI Foundry con un token de Microsoft Entra de
una identidad administrada en lugar de una clave API almacenada. Este es el
modo sin claves: nada que aprovisionar en el entorno, nada que rotar, y
ninguna clave puede filtrarse en los registros. Funciona para embeddings y
para cada función de chat.

- **Embeddings:** pon `embedding.azure.auth` en `"entra"`. El proveedor envía
  `Authorization: Bearer <token>` en lugar del encabezado `api-key`, y
  `AZURE_FOUNDRY_API_KEY` no se lee.
- **Funciones de chat** (extracción, resumen, rerank, expansión de consultas,
  detección de contradicciones, distillation): pon `llm.auth` en `"entra"` y
  dirige `llm.base_url` al recurso Foundry, p. ej.
  `https://<resource_name>.openai.azure.com/openai/v1`. Cada función de chat se
  autentica entonces con la identidad administrada en lugar de su clave
  específica, y su `model` debe coincidir con un nombre de despliegue en ese
  recurso.
- **Identidad:** la máquina o el contenedor necesita una identidad administrada
  (asignada por el sistema por defecto; con `entra.client_id` para una
  asignada por el usuario) con el rol **Cognitive Services OpenAI User** en la
  cuenta Foundry. El scope del token por defecto es
  `https://cognitiveservices.azure.com/.default` (`entra.scope`); los tokens se
  renuevan antes de expirar.
- **Fallos:** una identidad ausente o con errores nunca bloquea el servidor:
  el componente de salud `embedding` reporta `degraded` y la función afectada
  falla (o se degrada) según su propio contrato. Ni el token, ni la clave, ni
  el encabezado de autorización aparecen en registros ni cuerpos de error.
- **Aprovisionamiento:** `scripts/azure/Deploy-AzureFoundry.ps1 -ManagedIdentityPrincipalId <object-id> [-ChatModel <modelo>] [-DisableKeyAuth]`
  asigna el rol, despliega opcionalmente un modelo de chat, puede cambiar la
  cuenta a solo Entra y escribe `embedding.azure.auth: "entra"` en el
  `config.json` (sin guardar clave). Ver
  [`scripts/azure/README.md`](./scripts/azure/README.md).

Con los modos por defecto `"api-key"`, el comportamiento es exactamente el de
antes de que existiera esta función.

---

## Variables de Entorno

| Variable | Requerida | Predeterminado | Descripción |
|---|---|---|---|
| `OPENAI_API_KEY` | Sí (para el proveedor OpenAI) | — | Clave API de OpenAI. El servidor inicia en **modo degradado** si no está presente — la búsqueda semántica y la ingesta fallarán, pero la búsqueda de texto completo y las lecturas de categorías siguen funcionando. |
| `AZURE_FOUNDRY_API_KEY` | Sí (para el proveedor Azure con `embedding.azure.auth = "api-key"`, el valor por defecto) | — | Clave API de Azure para el endpoint de embeddings compatible con Azure OpenAI. No se lee en absoluto con `embedding.azure.auth = "entra"` (token de identidad administrada). |
| `BHGBRAIN_TOKEN` | Requerida para HTTP no-loopback | — | Bearer token para autenticación HTTP. El servidor **se niega a iniciar** si el host es no-loopback y esto no está configurado (a menos que `allow_unauthenticated_http: true`). |
| `QDRANT_API_KEY` | Requerida para Qdrant Cloud | — | Establece `qdrant.api_key_env` en la configuración con el nombre de esta variable. El nombre predeterminado del campo de configuración es `QDRANT_API_KEY`. |
| `BHGBRAIN_DEVICE_ID` | No | Auto-generado desde el hostname | Anular el identificador de dispositivo para configuraciones multi-dispositivo. Ver [Resolución de Identidad de Dispositivo](#resolución-de-identidad-de-dispositivo). |
| `BHGBRAIN_EXTRACTION_API_KEY` | No | Usa `OPENAI_API_KEY` como respaldo | Clave API para el modelo de extracción LLM, usada cuando `pipeline.extraction_enabled` es `true`. También el valor por defecto de `pipeline.summarization_model_env` (usado cuando `pipeline.summarization_enabled` es `true`) — apunta ese campo a otra variable si quieres una clave separada para el resumen; sin importar qué variable nombre `summarization_model_env`, usa `OPENAI_API_KEY` como respaldo igual que `extraction_model_env`. También la lee la fase de paráfrasis/HyDE con LLM de la expansión de consultas múltiples (`search.query_expansion.llm_paraphrase.enabled`, ver [Expansión de Consultas Múltiples](#expansión-de-consultas-múltiples)) y la detección de contradicciones (`pipeline.contradiction_detection.enabled`, ver [Deduplicación](#deduplicación)), ambas resuelven la clave de la misma forma desde `pipeline.extraction_model_env`, usando `OPENAI_API_KEY` como respaldo si no está definida. |
| `BHGBRAIN_RERANK_API_KEY` | No | — (**sin** respaldo a `OPENAI_API_KEY`) | Clave API para la etapa opcional de rerank de `recall`, usada cuando `search.rerank.enabled` es `true`. A diferencia de `BHGBRAIN_EXTRACTION_API_KEY`, no tiene respaldo implícito — activar el rerank es una decisión deliberada con clave propia, que nunca consume silenciosamente la clave/presupuesto de embeddings o extracción. Ver [Rerank](#rerank). |

Generar un bearer token seguro:

```bash
bhgbrain server token
# o sin la CLI:
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

---

## Ejecución del Servidor

### Modo stdio (MCP sobre stdin/stdout)

Este es el modo predeterminado utilizado por clientes MCP como Claude Desktop. El indicador `--stdio` solicita explícitamente el transporte stdio.

```bash
# Desarrollo (no se requiere compilación)
npm run dev

# Producción vía CLI
node dist/index.js --stdio

# Con un archivo de configuración personalizado
node dist/index.js --stdio --config=/path/to/config.json
```

### Modo HTTP

> Este transporte habla MCP real sobre HTTP — el transporte **Streamable HTTP** en
> `/mcp`, de modo que varios clientes MCP pueden compartir un único proceso de servidor
> de larga duración — además de una API REST simple (`POST /tool/:name`,
> `GET /resource`) para scripts, sondas de salud y la CLI. Ver
> «Configuración de clientes MCP» para apuntar un cliente compatible con Streamable
> HTTP a `/mcp`.

HTTP está habilitado por defecto en `127.0.0.1:3721`. Establece `BHGBRAIN_TOKEN` antes de iniciar si deseas acceso autenticado:

```bash
export OPENAI_API_KEY=sk-...
export BHGBRAIN_TOKEN=<your-token>
node dist/index.js
```

El servidor escucha en `http://127.0.0.1:3721` por defecto. Endpoints HTTP disponibles:

| Endpoint | Auth Requerida | Descripción |
|---|---|---|
| `GET /health/live` | No | Liveness: escueto, sin E/S de dependencias — se puede sondear a cualquier frecuencia |
| `GET /health/ready` | No | Readiness: comprobación cacheada de SQLite/Qdrant; 503 si una dependencia requerida está degradada |
| `GET /health` | Sí | Instantánea diagnóstica completa (embedding, retención, planificadores, circuit breakers, etc.) |
| `POST /mcp` | Sí | MCP Streamable HTTP en MCP SDK v2: sirve `2026-07-28` (sin handshake) y clientes de la era `2025` sin estado — no se expide ni se exige un id de sesión |
| `GET /mcp` | Sí | `405` — el transporte sin estado no ofrece un flujo de eventos independiente |
| `DELETE /mcp` | Sí | `405` — no hay ninguna sesión que terminar |
| `POST /tool/:name` | Sí | Capa de conveniencia REST: invocar una herramienta MCP por nombre directamente |
| `GET /resource?uri=...` | Sí | Capa de conveniencia REST: leer un recurso MCP por URI directamente |
| `GET /metrics` | Sí | Métricas en formato Prometheus (si `metrics_enabled: true`) |

Cada solicitud `POST /mcp` se sirve por sí misma: recibe un servidor MCP nuevo, en
memoria, y un transporte que comparten el mismo almacenamiento subyacente que los
endpoints REST, y al cerrarse la respuesta no queda nada retenido. No se expide ni se
exige ninguna `Mcp-Session-Id` — una solicitud que lleva una (resto de antes de la
actualización) se sirve y el encabezado se ignora —, así que un cliente inactivo, un
reinicio del servidor o un cliente sin `initialize` previo nunca necesita
reinicializarse. `GET /mcp` y `DELETE /mcp` responden `405`. Ver
[Salud y Métricas](#salud-y-métricas) para los detalles completos sin estado.

**Revisiones del protocolo (`2026-07-28` y era `2025`):** BHGBrain se ejecuta sobre
MCP SDK v2 (`@modelcontextprotocol/server` y `@modelcontextprotocol/node`). Un cliente
`2026-07-28` envía `MCP-Protocol-Version: 2026-07-28`, `Mcp-Method: <method>` y — para
`tools/call`, `resources/read` y `prompts/get` — `Mcp-Name: <name>` en cada solicitud,
sin un handshake `initialize` previo; una solicitud cuyos encabezados contradicen su
cuerpo JSON-RPC (o que nombra una versión no compatible) se rechaza con `400` antes de
que se ejecute ninguna herramienta. Los clientes de la era `2025` (por ejemplo, Kimi CLI
hoy) que abren con `initialize` (como `2025-11-25`) siguen funcionando sin estado con
respuestas JSON simples. Tanto stdio (`--stdio`) como HTTP sirven ambas eras, y cada
solicitud MCP registra `mcp_request` con su `era` (`modern` o `legacy`). Las llamadas a
herramientas de larga duración (`import`, `repair`, `consolidate list`, `backup create`)
se detienen en su siguiente punto seguro si el cliente se desconecta o cancela, e
`import` y `repair` transmiten `notifications/progress` cuando la solicitud lleva un
`_meta.progressToken`.

Ejemplos de verificación de salud:

```bash
curl http://127.0.0.1:3721/health/live
curl http://127.0.0.1:3721/health/ready
curl -H "Authorization: Bearer <your-token>" http://127.0.0.1:3721/health
```

Ejemplo de llamada a herramienta vía HTTP:

```bash
curl -X POST http://127.0.0.1:3721/tool/remember \
  -H "Authorization: Bearer <your-token>" \
  -H "Content-Type: application/json" \
  -d '{"content": "Our auth service uses JWT with 1h expiry", "type": "semantic", "tags": ["auth", "architecture"]}'
```

---

## Configuración del Cliente MCP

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

### Claude Desktop (CLI instalada globalmente)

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

### OpenClaw / mcporter (transporte Streamable HTTP)

El servidor HTTP de BHGBrain habla MCP real en `/mcp` mediante el transporte
**Streamable HTTP** (ver «Modo HTTP») — inicia el servidor una vez y apunta cada
cliente MCP a la misma URL, de modo que compartan un proceso de larga duración y un
backend SQLite/Qdrant, en lugar de que cada cliente lance su propio proceso hijo
`--stdio` aislado:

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

Inicia primero el servidor (`node dist/index.js` o `bhgbrain server start`) con
`BHGBRAIN_TOKEN` fijado al mismo valor usado en el encabezado anterior.

#### Transporte stdio (alternativa: un proceso por cliente)

Los clientes que solo soportan stdio (o que no deben compartir un servidor en
ejecución) todavía pueden lanzar su propio proceso hijo `bhgbrain-server --stdio`. Esto
sigue totalmente soportado, pero cada cliente que lo haga obtiene su propio proceso
aislado — ningún estado se comparte con otros clientes hasta que se escribe en
SQLite/Qdrant.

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

O contra una copia del código fuente en lugar del binario instalado globalmente:

```json
{
  "mcpServers": {
    "bhgbrain": {
      "transport": "stdio",
      "command": "node",
      "args": ["/ruta/a/BHGBrain/dist/index.js", "--stdio"],
      "env": {
        "OPENAI_API_KEY": "sk-...",
        "QDRANT_API_KEY": "..."
      }
    }
  }
}
```

> **¿Ejecutas OpenClaw dentro de WSL o de un contenedor con el transporte stdio?**
> BHGBrain debe estar instalado en ese mismo entorno. stdio significa que el cliente
> lanza el servidor como proceso hijo, así que el servidor no puede vivir en otra
> distribución o contenedor. El transporte Streamable HTTP anterior evita esto por
> completo — apunta a los clientes en cualquier entorno a la misma URL
> `http://host:3721/mcp`. Para compartir memoria entre instancias de servidor
> separadas, da a cada instalación su propia base SQLite y apunta todas al mismo
> clúster de Qdrant (ver «Memoria Multi-Dispositivo»).

---

## Memoria Multi-Dispositivo

BHGBrain soporta la ejecución de múltiples instancias en diferentes máquinas (p.ej., una estación de trabajo principal y un entorno de desarrollo en la nube) que comparten el mismo backend de Qdrant Cloud. Cada instancia mantiene su propia base de datos SQLite local mientras lee y escribe en un almacén de vectores compartido.

### Cómo Funciona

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

Cada escritura de memoria almacena el contenido completo tanto en SQLite (local) como en el payload de Qdrant (compartido). Esto significa:

- **Sin punto único de fallo**: Si el SQLite de un dispositivo se pierde, el contenido puede recuperarse desde Qdrant.
- **Visibilidad entre dispositivos**: Todos los dispositivos ven todas las memorias vía Qdrant, incluso si su SQLite local solo tiene un subconjunto.
- **Seguimiento de procedencia**: Cada memoria se etiqueta con el `device_id` de la instancia que la creó.

### Resolución de Identidad de Dispositivo

Cada instancia de BHGBrain resuelve un `device_id` estable al iniciar, usando este orden de prioridad:

1. **Variable de entorno**: `BHGBRAIN_DEVICE_ID` — tiene prioridad sobre un valor persistido, siguiendo el contrato de "las variables de entorno ganan" usado para cualquier otro override `BHGBRAIN_*` (ver [Configuración vs. entorno](#configuración)). Cuando anula un `device.id` previamente persistido, el nuevo valor se vuelve a persistir.
2. **Configuración explícita/persistida**: Campo `device.id` en `config.json`
3. **Auto-generado**: Derivado de `os.hostname()`, en minúsculas y sanitizado a `[a-zA-Z0-9._-]`

En la primera ejecución, el ID resuelto se persiste en `config.json` para que permanezca estable entre reinicios, incluso si el hostname cambia posteriormente. `config.json` solo se reescribe cuando el device id fue recién generado o cambiado por un override de entorno — un arranque en estado estable con un id ya persistido y sin cambios no realiza ninguna escritura.

```jsonc
// config.json — sección de dispositivo
{
  "device": {
    "id": "cpc-kevin-98f91"   // auto-generado desde el hostname, o establecido explícitamente
  }
}
```

El `device_id` aparece en:
- Cada payload de Qdrant (como campo indexado por keyword)
- Cada registro de memoria en SQLite
- Resultados de búsqueda (para que los llamadores puedan identificar qué dispositivo creó una memoria)

### Qdrant Compartido, SQLite Local

Cada dispositivo mantiene su propia base de datos SQLite de forma independiente. No hay protocolo de sincronización entre dispositivos — Qdrant es la capa compartida.

**Lo que ve cada dispositivo:**

| Fuente | Dispositivo A ve | Dispositivo B ve |
|---|---|---|
| Memorias del Dispositivo A (vía SQLite local) | ✅ Registro completo | ❌ No está en SQLite local |
| Memorias del Dispositivo A (vía fallback de Qdrant) | ✅ Registro completo | ✅ Contenido desde payload de Qdrant |
| Memorias del Dispositivo B (vía SQLite local) | ❌ No está en SQLite local | ✅ Registro completo |
| Memorias del Dispositivo B (vía fallback de Qdrant) | ✅ Contenido desde payload de Qdrant | ✅ Registro completo |

Cuando una búsqueda devuelve una memoria que existe en Qdrant pero no en el SQLite local, BHGBrain construye el resultado desde el payload de Qdrant en lugar de descartarla silenciosamente. Esto significa que ambos dispositivos obtienen resultados de búsqueda completos independientemente de qué dispositivo creó la memoria.

### Reparación y Recuperación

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

La herramienta `repair` reconstruye el SQLite local de un dispositivo desde Qdrant. Úsala después de:

- Configurar un nuevo dispositivo que comparte un backend de Qdrant existente
- Recuperarse de una pérdida de datos de SQLite
- Migrar a una nueva máquina

> **Solo CLI por defecto:** `security.expose_admin_tools` es `false` por defecto, por lo
> que `repair` no se ofrece a llamadores MCP o REST. Ejecútalo desde la línea de
> comandos (`bhgbrain repair --from-qdrant`, `bhgbrain repair --re-embed` o
> `bhgbrain repair --reconcile`), o
> establece `security.expose_admin_tools: true` para habilitarlo vía MCP y REST (ver
> [Exposición de Herramientas de Operador](#exposición-de-herramientas-de-operador)).

```json
// Vista previa de lo que se recuperaría (sin cambios)
{ "dry_run": true }

// Recuperar todas las memorias desde Qdrant al SQLite local
{ "dry_run": false }

// Recuperar solo memorias creadas por un dispositivo específico
{ "device_id": "cpc-kevin-98f91", "dry_run": false }
```

La herramienta de reparación:
- Recorre todos los puntos en todas las colecciones `bhgbrain_*` de Qdrant
- Inserta cualquier memoria con `content` en su payload de Qdrant que falte en el SQLite local
- Preserva la procedencia original del `device_id` (o etiqueta con el ID del dispositivo local si no existe ninguno)
- Reporta: colecciones escaneadas, puntos escaneados, recuperados, omitidos (sin contenido), errores

**Nota**: Las memorias almacenadas antes de que se añadiera la función de contenido en Qdrant (pre-1.3) no tienen contenido en su payload de Qdrant y no pueden recuperarse vía reparación. Solo los metadatos (etiquetas, tipo, importancia) sobreviven para esas entradas.

**Hidratación automática en cada inicio, de forma reanudable.** La misma recuperación también se ejecuta automáticamente en cada inicio del servidor (no solo con `repair --from-qdrant`), delimitada por colección de Qdrant en lugar de condicionada al recuento local de memorias: el resultado de cada colección se registra de forma duradera (`complete` o `failed`) en SQLite local, de modo que una colección cuya hidratación falla (un fallo transitorio de red/Qdrant, no un problema de datos por punto — ver la nota anterior) se reintenta en el *siguiente* inicio en lugar de que una colección anterior hidratada con éxito enmascare el fallo permanentemente. Una colección ya registrada como `complete` se omite (no se vuelve a escanear) en la ruta automática, por lo que un almacén completamente hidratado solo cuesta una llamada económica de listado de colecciones de Qdrant en cada inicio, no un reescaneo completo — `bhgbrain repair --from-qdrant`, en cambio, siempre realiza un reescaneo completo de cada colección independientemente del estado registrado, ya que ese comando es en sí mismo una solicitud de recuperación deliberada. `components.bootstrap_hydration` de `health://status` reporta `"degraded"` mientras alguna colección esté registrada como `failed`, nombrándola, de modo que una colección atascada sea visible sin leer los logs.

### Migración de Modelo de Embedding

Cada vector se marca en el momento de la escritura con una identidad cualificada por
proveedor — `<provider>/<model>@<dimensions>` (p. ej. `openai/text-embedding-3-small@1536`)
— tanto en la fila de SQLite como en el payload de Qdrant. El almacén también recuerda
esta identidad como su expectativa, adoptada la primera vez que se escribe tras el
arranque.

Esto existe porque mezclar espacios de embedding es una corrupción silenciosa: si
cambia `embedding.provider` o `embedding.model` en `config.json` manteniendo las
mismas dimensiones (p. ej. cambiando a un despliegue de Azure de la misma familia de
modelos), nada a nivel de Qdrant lo detecta — los nuevos vectores se mezclan en la
misma colección que los antiguos, la similitud coseno entre los dos espacios carece
de sentido, y tanto la relevancia del recall como la deduplicación (los puntajes del
candidato más cercano y de la ventana de candidatos que alimentan los umbrales 0.92/0.98) se degradan silenciosamente. Un
cambio de dimensiones falla ruidosamente con un error opaco de Qdrant; el marcado de
procedencia hace que ambos casos sean ruidosos y accionables.

**Qué ocurre tras un cambio de modelo:**

1. En el siguiente arranque (o chequeo de salud), la identidad esperada registrada por
   el almacén ya no coincide con la configuración activa. El componente de salud
   `embedding` se degrada con un mensaje que nombra ambas identidades, y se registra
   una advertencia estructurada `embedding_identity_mismatch`.
2. Mientras `embedding.refuse_writes_on_model_mismatch` sea `true` (por defecto),
   las escrituras que producen vectores (remember, re-embeddings disparados por
   tags, reconciliación de restauración) fallan con un error `CONFLICT` accionable
   que nombra la ruta de re-embedding. Las lecturas siguen funcionando — recall y
   search siguen sirviendo los vectores antiguos, solo con salud degradada.
3. Ejecute la migración:

   ```bash
   bhgbrain repair --re-embed              # migrar filas con marca obsoleta
   bhgbrain repair --re-embed --dry-run    # previsualizar cuántas filas se re-embeberían
   bhgbrain repair --re-embed --include-legacy   # incluir también filas sin marca alguna
   ```

   O, cuando `security.expose_admin_tools: true` está configurado, mediante la
   herramienta MCP/REST `repair` con `mode: "re-embed"` (ver
   [Referencia de Herramientas MCP](#referencia-de-herramientas-mcp)). La migración
   re-embebe las memorias no coincidentes en lotes acotados y reanudables — la
   propia marca es el marcador de progreso, por lo que una ejecución interrumpida
   se reanuda sin repetir filas ya completadas, y el fallo de un solo
   embed/upsert se aísla en lugar de abortar todo el lote.
4. Una vez que no quedan filas con marca obsoleta, la identidad esperada del
   almacén se actualiza automáticamente y la degradación de salud `embedding`
   desaparece — sin reinicio.

**Notas:**
- Las filas heredadas escritas antes del marcado de procedencia no tienen marca
  (`null`) y se tratan como "desconocidas" — se excluyen del re-embedding a menos
  que se pase `--include-legacy` / `include_legacy: true`, para que una primera
  actualización no dispare por sorpresa un re-embedding completo del corpus (y su
  coste de API de embedding).
- El re-embedding siempre lo inicia el operador — nunca se dispara
  automáticamente, porque llama a la API de pago de embeddings una vez por cada
  memoria migrada.
- Configure `embedding.refuse_writes_on_model_mismatch` en `false` solo si desea
  intencionadamente que las escrituras continúen mezclando espacios de embedding
  (p. ej. una ventana de migración deliberada y monitorizada) — la marca sigue
  registrando lo que ocurrió.
- Las memorias archivadas nunca se re-embeben; sus vectores ya se eliminaron por
  diseño (ver [Decaimiento, Limpieza y Archivado](#decaimiento-limpieza-y-archivado)).

### Ejemplo de Configuración Multi-Dispositivo

**Dispositivo A** (`config.json`):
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

**Dispositivo B** (`config.json`):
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

Ambos apuntan al mismo clúster de Qdrant. Cada uno obtiene su propio `device_id`. Todas las memorias fluyen a las mismas colecciones de vectores y son visibles para ambas instancias.

---

## Gestión de Memorias

Esta sección describe el ciclo de vida completo de las memorias — desde la ingesta hasta la clasificación, deduplicación, seguimiento de accesos, promoción, decaimiento y eventual expiración o retención permanente.

### Modelo de Datos de Memoria

Cada memoria almacenada en BHGBrain es un `MemoryRecord` con los siguientes campos:

| Campo | Tipo | Descripción |
|---|---|---|
| `id` | `string (UUID)` | Identificador único global |
| `namespace` | `string` | Namespace de alcance (p.ej., `"global"`, `"project/alpha"`, `"user/kevin"`) |
| `collection` | `string` | Sub-agrupación dentro de un namespace (p.ej., `"general"`, `"architecture"`, `"decisions"`) |
| `type` | `"episodic" \| "semantic" \| "procedural"` | Tipo de memoria (ver Tipos de Memoria) |
| `category` | `string \| null` | Nombre de categoría si esta memoria está adjunta a una categoría de política persistente |
| `content` | `string` | El contenido completo de la memoria (hasta 100.000 caracteres) |
| `summary` | `string` | Resumen de la primera línea generado automáticamente (hasta 120 caracteres) |
| `tags` | `string[]` | Etiquetas de forma libre (alfanumérico + guiones, máx. 20 etiquetas, máx. 100 chars cada una). Incluye tanto etiquetas proporcionadas por el llamador como etiquetas auto-derivadas del contenido — ver [Etiquetado Automático](#etiquetado-automático). |
| `source` | `"cli" \| "api" \| "agent" \| "import" \| "distillation"` | Cómo se creó la memoria. `"distillation"` solo lo escribe el trabajo de destilación programado (ver [Destilación de Memoria](#destilación-de-memoria)) |
| `checksum` | `string` | Hash SHA-256 del contenido normalizado (usado para deduplicación exacta) |
| `embedding` | `number[]` | Embedding vectorial (no almacenado en SQLite; vive en Qdrant) |
| `importance` | `number (0–1)` | Puntuación de importancia (por defecto 0.5) |
| `retention_tier` | `"T0" \| "T1" \| "T2" \| "T3"` | Nivel del ciclo de vida que gobierna el TTL y el comportamiento de limpieza |
| `expires_at` | `string (ISO 8601) \| null` | Marca de tiempo de expiración (null para T0 — nunca expira) |
| `decay_eligible` | `boolean` | Si la memoria participa en la limpieza por TTL (false para T0) |
| `review_due` | `string (ISO 8601) \| null` | Fecha de revisión T1 (establecida en created_at + 365 días; se restablece en el acceso) |
| `access_count` | `number` | Número de veces que esta memoria ha sido recuperada |
| `last_accessed` | `string (ISO 8601)` | Marca de tiempo de la recuperación más reciente |
| `last_operation` | `"ADD" \| "UPDATE" \| "DELETE" \| "NOOP"` | Operación de escritura más reciente aplicada |
| `merged_from` | `string \| null` | ID de la memoria desde la que se fusionó esta (ruta UPDATE de dedup) |
| `derived_from` | `string[] \| null` | IDs de las memorias episódicas T2/T3 archivadas de las que se destiló esta memoria. Solo lo establece el trabajo de destilación; `null` en cualquier escritura ordinaria (ver [Destilación de Memoria](#destilación-de-memoria)) |
| `archived` | `boolean` | Si esta memoria está archivada de forma flexible (excluida de búsqueda/recall) |
| `vector_synced` | `boolean` | Si el vector de Qdrant está sincronizado con el estado de SQLite |
| `pinned` | `boolean` | Si esta memoria se incluye siempre en los payloads de `memory://inject`, limitado por `defaults.pin_limit_per_namespace`; no afecta a `search`/`recall` |
| `device_id` | `string \| null` | Identificador de la instancia de BHGBrain que creó esta memoria (ver [Memoria Multi-Dispositivo](#memoria-multi-dispositivo)) |
| `created_at` | `string (ISO 8601)` | Marca de tiempo de creación |
| `updated_at` | `string (ISO 8601)` | Marca de tiempo de la última actualización |
| `last_accessed` | `string (ISO 8601)` | Marca de tiempo de la última recuperación |

#### Esquema SQLite

La tabla `memories` tiene índices exhaustivos para un filtrado eficiente:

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

#### Índices de Payload de Qdrant

Cada colección de Qdrant mantiene los siguientes índices de payload para un filtrado eficiente en el lado vectorial:

- `namespace` (keyword)
- `type` (keyword)
- `retention_tier` (keyword)
- `decay_eligible` (boolean)
- `expires_at` (integer — almacenado como segundos de época Unix)
- `device_id` (keyword)

---

### Tipos de Memoria

Cada memoria se clasifica en uno de tres tipos semánticos. El tipo se usa para filtrar en recall y búsqueda, e influye en el nivel de retención predeterminado asignado durante la ingesta.

| Tipo | Significado | Contenido Típico | Nivel Predeterminado |
|---|---|---|---|
| `episodic` | Un evento, observación u ocurrencia específica en un momento del tiempo | Resultados de reuniones, sesiones de depuración, contexto de tareas, lo que ocurrió durante un sprint | `T2` (operacional) |
| `semantic` | Un hecho, concepto o pieza de conocimiento no vinculada a un momento específico | Cómo funciona un sistema, qué significa un término, un valor de configuración, un modelo de datos | `T2` (operacional) |
| `procedural` | Un proceso, flujo de trabajo o instrucción de cómo hacer algo | Runbooks, pasos de despliegue, estándares de codificación, cómo realizar una tarea | `T1` (institucional) |

**Cómo el tipo afecta la asignación de nivel:**
- `source: agent` + `type: procedural` → auto-asignado `T1` (institucional)
- `source: agent` + `type: episodic` → auto-asignado `T2` (operacional)
- `source: cli` (cualquier tipo) → auto-asignado `T2` (operacional)
- `source: import` con señales de contenido T0 → `T0` independientemente del tipo

Si no proporcionas un tipo, el pipeline usa `"semantic"` por defecto.

---

### Namespaces y Colecciones

Los **namespaces** son identificadores de alcance de nivel superior que aíslan memorias de diferentes contextos, usuarios o proyectos. Todas las operaciones de herramientas requieren un namespace (por defecto: `"global"`).

- Patrón de namespace: `^[a-zA-Z0-9/-]{1,200}$` — caracteres alfanuméricos, guiones y barras diagonales
- Ejemplos: `"global"`, `"project/alpha"`, `"user/kevin"`, `"tenant/acme-corp"`
- Las memorias en diferentes namespaces nunca se devuelven en las búsquedas de los demás
- Cada par namespace+colección se mapea a una colección separada de Qdrant (llamada `bhgbrain_{namespace}_{collection}`)

Las **colecciones** son sub-grupos dentro de un namespace. Te permiten particionar memorias por tema o propósito sin crear namespaces completamente separados.

- Patrón de colección: `^[a-zA-Z0-9-]{1,100}$`
- Ejemplos: `"general"`, `"architecture"`, `"decisions"`, `"onboarding"`
- Las colecciones se rastrean en la tabla SQLite `collections` con su modelo de embedding y dimensiones bloqueados al momento de la creación — no puedes mezclar modelos de embedding dentro de una colección
- Usa la herramienta MCP `collections` para listar, crear o eliminar colecciones

**Garantías de aislamiento:**
- Las consultas SQLite siempre filtran primero por `namespace`
- Las búsquedas de Qdrant incluyen un filtro de payload `namespace` incluso al buscar en una colección específica
- Eliminar una colección elimina todas las memorias asociadas tanto de SQLite como de Qdrant

---

### Niveles de Retención

A cada memoria se le asigna un **nivel de retención** en el momento de la ingesta que gobierna todo su ciclo de vida — cuánto tiempo vive, cómo se limpia, qué tan estrictamente se deduplica y si alguna vez expira.

| Nivel | Etiqueta | TTL Predeterminado | Elegible para Decaimiento | Ejemplos |
|---|---|---|---|---|
| `T0` | **Fundacional** | Nunca (permanente) | No | Referencias de arquitectura, requisitos legales, políticas de empresa, mandatos de cumplimiento, estándares contables, ADRs, runbooks de seguridad |
| `T1` | **Institucional** | 365 días desde el último acceso | Sí (con seguimiento de review_due) | Decisiones de diseño de software, contratos de API, runbooks de despliegue, estándares de codificación, acuerdos con proveedores, conocimiento procedimental |
| `T2` | **Operacional** | 90 días desde el último acceso | Sí | Estado del proyecto, decisiones de sprint, resultados de reuniones, investigaciones técnicas, contexto de tareas actuales |
| `T3` | **Transitorio** | 30 días desde el último acceso | Sí | Tickets de soporte, resúmenes de correos, informes diarios, sesiones de depuración ad-hoc, notas de tareas de corta duración |

**Propiedades clave por nivel:**

- **T0**: `expires_at` es siempre `null`. `decay_eligible` es siempre `false`. Las memorias T0 no pueden ser limpiadas automáticamente. Las actualizaciones a memorias T0 desencadenan una instantánea de revisión en la tabla `memory_revisions` (historial de solo adición). Las memorias T0 nunca decaen en el ranking compuesto (`decay_per_day.T0` es `0` por defecto), lo que les da una ventaja de ranking duradera en todos los modos de búsqueda.

- **T1**: `review_due` se establece en `created_at + 365 días` y se restablece en cada acceso. Las memorias que se acercan a su `expires_at` se marcan con `expiring_soon: true` en los resultados de búsqueda.

- **T2**: El nivel predeterminado para la mayoría de las memorias. Ventana deslizante de 90 días — cada acceso restablece el reloj de TTL.

- **T3**: El nivel más agresivo. El contenido transitorio identificado por patrones (tickets, correos, notas de standup) se clasifica automáticamente aquí. Ventana deslizante de 30 días.

**Presupuestos de capacidad:**

| Nivel | Presupuesto Predeterminado | Notas |
|---|---|---|
| T0 | Ilimitado | El conocimiento fundacional debe caber siempre |
| T1 | 100.000 | Conocimiento institucional |
| T2 | 200.000 | Memorias operacionales |
| T3 | 200.000 | Memorias transitorias |

Cuando se supera el presupuesto de un nivel, el endpoint de salud informa `degraded` y el trabajo de limpieza prioriza ese nivel en el siguiente ciclo.

---

### Ciclo de Vida por Nivel — Asignación, Promoción, Ventana Deslizante

#### Asignación de Nivel

La asignación de nivel ocurre durante el pipeline de escritura, en este orden de prioridad:

1. **Anulación explícita del llamador:** Si se pasa `retention_tier` a la herramienta `remember`, se usa incondicionalmente.

2. **Basado en categoría:** Si la memoria está adjunta a una categoría (vía el campo `category`), siempre es `T0`. Las categorías representan slots de política persistente y nunca expiran.

3. **Heurísticas de fuente + tipo:**
   - `source: agent` + `type: procedural` → `T1`
   - `source: agent` + `type: episodic` → `T2`
   - `source: cli` → `T2`

4. **Coincidencia de patrones de contenido para señales transitorias (→ T3):**
   - Referencias de Jira/tickets: `JIRA-1234`, `incident-456`, `case-789`
   - Metadatos de correo: `From:`, `Subject:`, `fw:`, `re:`
   - Marcadores temporales: `today`, `this week`, `by friday`, `standup`, `meeting minutes`, `action items`
   - Referencias de trimestre: `Q1 2026`, `Q3 2025`

5. **Señales de palabras clave T0 (→ T0 para importaciones):**
   Si `source: import` y el contenido o las etiquetas contienen cualquiera de:
   `architecture`, `design decision`, `adr`, `rfc`, `contract`, `schema`, `legal`, `compliance`, `policy`, `standard`, `accounting`, `security`, `runbook`
   → asignado `T0`.

6. **Señales de palabras clave T0 (→ T0 para cualquier fuente):**
   Se verifican las mismas palabras clave T0 para todas las fuentes (primero se verifican los patrones transitorios T3). Si una palabra clave T0 coincide sin un patrón transitorio, la memoria es `T0`.

7. **Predeterminado:** `T2` — el predeterminado seguro y tolerante.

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

#### Metadatos de Nivel Calculados en la Asignación

```typescript
{
  retention_tier: "T2",               // nivel asignado
  expires_at: "2026-06-14T12:00:00Z", // created_at + días TTL
  decay_eligible: true,               // false solo para T0
  review_due: null                    // establecido solo para T1
}
```

Para memorias T1, `review_due` se establece en `created_at + tier_ttl.T1` (365 días por defecto) y se restablece en cada recuperación.

#### Auto-Promoción por Acceso

Cuando una memoria en el nivel `T2` o `T3` alcanza el umbral de acceso (`auto_promote_access_threshold`, por defecto 5), se promueve automáticamente un nivel:

- `T3` → `T2`
- `T2` → `T1`

La promoción no puede ocurrir automáticamente a `T0`. La actualización manual a `T0` es posible pasando `retention_tier: "T0"` en una llamada `remember` posterior (lo que desencadena la ruta UPDATE) o vía el comando CLI `bhgbrain tier set <id> T0`.

La promoción es **monotónica** — la degradación automática nunca ocurre. La degradación de nivel requiere acción explícita del usuario.

Cuando se promueve una memoria, su `expires_at` se recalcula desde el TTL del nuevo nivel usando la marca de tiempo actual como ancla de la ventana deslizante.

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

#### Expiración con Ventana Deslizante

Cuando `sliding_window_enabled: true` (el valor predeterminado), cada recuperación exitosa vía `recall`, `search` o `memory://inject` restablece el reloj de TTL:

```
new expires_at = max(current expires_at, now + tier_ttl)
```

Esto significa que una memoria en uso activo nunca expira, mientras que una memoria que nunca es recuperada alcanza su TTL y se limpia. Las memorias a las que se accede una vez en el último momento reciben una ventana TTL completamente nueva desde ese acceso.

El seguimiento de accesos se realiza en lote después de cada búsqueda (volcado diferido de hasta 5 segundos) para evitar escrituras síncronas en la base de datos en la ruta de lectura.

---

### Deduplicación

BHGBrain evita almacenar contenido duplicado o casi duplicado mediante un pipeline de deduplicación en dos fases.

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

#### Fase 1: Deduplicación Exacta (Checksum)

Antes de generar cualquier embedding, el contenido normalizado se hashea con SHA-256. Si ya existe una memoria con el mismo namespace y checksum (y no está archivada), la operación devuelve `NOOP` inmediatamente sin ninguna llamada a la API.

```
checksum = SHA-256(normalizeContent(content))
```

#### Fase 2: Deduplicación Semántica (Similitud Vectorial)

Si no se encuentra ninguna coincidencia exacta, el contenido se embede y se recuperan de Qdrant las 10 memorias existentes más similares en la colección. Basándose en las puntuaciones de similitud coseno y el nivel asignado a la memoria, se toma una de cuatro decisiones:

| Decisión | Condición | Efecto |
|---|---|---|
| `NOOP` | Puntuación del candidato más cercano ≥ umbral noop | El contenido se considera un duplicado; devuelve el ID de la memoria existente sin escribir |
| `DELETE` | Puntuación del candidato más cercano ≥ umbral update **y** el contenido invalida explícitamente la coincidencia (p. ej. "ya no es cierto", "corrección:", "olvida eso") | La memoria existente se elimina y el candidato se guarda como una nueva memoria que la referencia mediante `merged_from` |
| `DELETE` (opcional) | La puntuación del candidato más cercano está en la banda update, la heurística de frases anterior **no** se activó, `pipeline.contradiction_detection.enabled` es `true`, y una verificación de entailment por LLM clasifica al candidato como `contradict` respecto a la memoria coincidente | Mismo efecto que el `DELETE` activado por frase anterior — la memoria existente se elimina y el candidato se guarda como una nueva memoria que la referencia mediante `merged_from` |
| `UPDATE` | Puntuación del candidato más cercano ≥ umbral update | El contenido es una actualización del existente; fusiona etiquetas, actualiza contenido y checksum, preserva el ID |
| `UPDATE` (corroborado) | Puntuación del candidato más cercano < umbral update, **pero** al menos `deduplication.corroboration_count` candidatos dentro de la ventana de los `deduplication.candidate_window` principales (incluido el más cercano) puntúan ≥ `umbral update − deduplication.corroboration_margin` | Varias memorias casi idénticas forman un cúmulo independiente cerca del umbral; se fusiona con el candidato de mayor puntuación, igual que un `UPDATE` directo |
| `ADD` | Puntuación del candidato más cercano < umbral update y no se encuentra ningún cúmulo corroborado | Memoria genuinamente nueva; crea con un nuevo UUID |

El diagrama anterior muestra las rutas NOOP/UPDATE/ADD; DELETE es una variante de la ruta UPDATE que se toma cuando se activa la heurística de invalidación basada en frases, o (opcional, ver abajo) cuando una verificación de entailment por LLM clasifica un candidato en la banda update como contradictorio respecto a la memoria existente. NOOP y DELETE siempre se deciden únicamente en función del candidato más cercano — la corroboración nunca se les aplica (ver "Ventana de candidatos y corroboración" más abajo).

**Detección de contradicciones (opcional, desactivada por defecto):** la heurística de frases anterior solo detecta candidatos que dicen explícitamente que son una corrección ("ya no es cierto", "corrección:", ...). Un candidato sobre el mismo tema que entra en conflicto sin usar una de esas frases — p. ej. "Migramos a Postgres" llegando cuando el almacén ya tiene "usamos MySQL" — pasa silenciosamente a `UPDATE` y ambos hechos coexisten. Establecer `pipeline.contradiction_detection.enabled: true` cierra esa brecha: para candidatos que caen en la banda update *y* no activan ya la heurística de frases, la pipeline hace una llamada al LLM (reutilizando las credenciales de `pipeline.extraction_model` / `pipeline.extraction_model_env` — sin configuración de modelo o clave de API separada) que clasifica al candidato frente a la memoria coincidente como `agree`, `refine`, o `contradict`. Solo `contradict` cambia el comportamiento, dirigiéndose a la misma ruta de eliminar-y-reemplazar que la heurística de frases; `agree`/`refine` caen ambos al `UPDATE` existente, idéntico al comportamiento actual. La heurística de frases siempre se comprueba primero y corta sin llamada al LLM siempre que coincide, así que las correcciones explícitas siguen siendo gratuitas e instantáneas.

| Campo `pipeline.contradiction_detection.*` | Por defecto | Significado |
|---|---|---|
| `enabled` | `false` | Activa la verificación de entailment por LLM para escrituras en la banda update. Desactivado por defecto: sin cambio de comportamiento, sin latencia/coste adicional, hasta que un operador lo active. |
| `timeout_ms` | `5000` | Límite superior de la llamada de entailment. Ante timeout, error de red, respuesta no-2xx, o una clasificación no analizable/fuera de lista, la pipeline falla de forma segura — procede exactamente como si la función estuviera desactivada para esa escritura — y registra una advertencia `contradiction_check_degraded` en lugar de bloquear o rechazar la escritura. |

**Compensación a considerar antes de activarlo:** la brecha actual es un falso *negativo* (una contradicción real pasa desapercibida; ambas memorias persisten, y una corrección explícita posterior aún lo soluciona). Que el LLM clasifique erróneamente `refine` como `contradict` es un falso *positivo* que elimina silenciosamente una memoria que aún era cierta — y como eliminar-y-reemplazar no preserva el contenido de la memoria eliminada en el historial de revisiones, esa pérdida no es trivialmente recuperable. La verificación se solicita de forma conservadora (temperatura 0, "sin confianza → no contradict") y se distribuye desactivada por defecto por esta razón; actívala teniendo en cuenta esa compensación.

**Umbrales de deduplicación específicos por nivel:**

El `similarity_threshold` base (por defecto 0.92) se ajusta por nivel porque las memorias T0/T1 requieren coincidencias más estrictas (los casi-duplicados pueden representar versionado intencional), y T3 es más agresivo:

| Nivel | Umbral NOOP | Umbral UPDATE |
|---|---|---|
| `T0` | 0.98 | max(base, 0.95) |
| `T1` | 0.98 | max(base, 0.95) |
| `T2` | 0.98 | base (0.92) |
| `T3` | 0.95 | max(base, 0.90) |

**Ventana de candidatos y corroboración:**

La búsqueda de similitud en Qdrant ya recupera los 10 candidatos principales, pero por defecto el clasificador solo inspecciona el único más cercano para las decisiones NOOP/DELETE/UPDATE directo. Cuando ese candidato más cercano queda *por debajo* del umbral update, la pipeline además comprueba si varios otros candidatos forman de manera independiente un cúmulo cerca del mismo umbral — varias casi-repeticiones del mismo hecho deberían fusionarse en una sola memoria en lugar de que cada una añada una variante nueva por ADD. En concreto: dentro de los `deduplication.candidate_window` candidatos principales (por defecto 5, con tope 10 — el límite ya recuperado), si al menos `deduplication.corroboration_count` (por defecto 2) de ellos puntúan ≥ `umbral update − deduplication.corroboration_margin` (por defecto 0.03), la escritura clasifica `UPDATE` contra el de mayor puntuación de esos candidatos en lugar de `ADD`. Esto es solo una escalada en un sentido: puede convertir un `ADD` en un `UPDATE`, pero nunca cambia una decisión `NOOP` o `DELETE`, y siempre apunta al candidato de mayor puntuación (sin necesidad de nueva lógica de desempate). Establece `deduplication.corroboration_enabled: false` para desactivar completamente esta ruta y restaurar la clasificación previa al ensanchado (solo candidato único); esto es independiente de `deduplication.enabled`, que desactiva la deduplicación semántica por completo. Cuando la ruta de corroboración se activa, emite un registro de advertencia estructurado `corroborated_dedup` (`targetId`, `topScore`, `corroborators`) para que los operadores puedan monitorear la frecuencia con que se activa y ajustar el margen/conteo.

**Comportamiento de fusión en UPDATE:**
- Las etiquetas se unen (etiquetas existentes ∪ etiquetas nuevas)
- El contenido se reemplaza con la nueva versión
- La importancia se establece en `max(importancia existente, importancia nueva)`
- El nivel de retención y la expiración se recalculan desde la clasificación del nuevo contenido

**Comportamiento de reserva:**
Si el proveedor de embeddings no está disponible y `pipeline.fallback_to_threshold_dedup: true`, el pipeline pasa a una ruta de deduplicación sin vectores en lugar de fallar la escritura. Las coincidencias exactas de checksum siguen resolviéndose directamente como `NOOP`, igual que en la Fase 1. Para el resto, el pipeline usa la búsqueda de texto completo de SQLite sobre el mismo namespace/colección para encontrar la memoria existente más cercana y la puntúa con una similitud determinista de solapamiento de palabras (no la puntuación coseno vectorial); en o por encima del umbral `update` el contenido se fusiona en esa memoria (`UPDATE`, con `vector_synced: false`), de lo contrario se escribe como una nueva memoria solo en SQLite (`ADD`, `vector_synced: false`). En cualquier caso, la memoria estará disponible para búsqueda de texto completo pero no para búsqueda semántica hasta que se restaure la sincronización con Qdrant, y entrar en esta ruta registra una advertencia estructurada `degraded_write`.

---

### Etiquetado Automático

La mayoría de las escrituras no llevan etiquetas proporcionadas por el llamador, lo
que deja sin efecto el filtro `tags` de `recall`/`search` y la ponderación 2× de
coincidencias de etiquetas en la búsqueda de texto completo. Cuando
`pipeline.auto_tag_enabled` es `true` (predeterminado), el pipeline de escritura
ejecuta un extractor determinista y sin dependencias sobre el contenido normalizado
de cada candidato — sin llamada a LLM, sin red — y une los resultados con cualquier
etiqueta proporcionada por el llamador. La extracción ocurre antes de la
clasificación de deduplicación, por lo que nunca cambia si una escritura se clasifica
como `ADD`/`UPDATE`/`DELETE`/`NOOP`.

**Categorías de extracción** (en orden de prioridad — las categorías de mayor
prioridad se conservan primero si el conjunto de etiquetas combinado debe recortarse):

1. **Tokens con forma de código** — spans de código en línea de markdown
   (`` `useEffect` ``) e identificadores camelCase/PascalCase/`snake_case`/con puntos
   (`extractionEnabled`, `search.ranking.enabled`), con un mínimo de 5 caracteres
   para reducir el ruido de coincidencias cortas accidentales.
2. **Rutas de archivo** — rutas separadas por barras que terminan en una extensión
   reconocida (`src/pipeline/index.ts`), más un conjunto cerrado de nombres de
   archivo con punto (`package.json`, `README.md`, `Dockerfile`, ...) reconocidos sin
   necesidad de directorio.
3. **Abreviaturas de repositorio** — tokens de dos segmentos con forma
   `owner/repo` cuyo segmento final no tiene una extensión reconocida
   (`bhgbrain/core`); un token cuyo segmento final sí tiene extensión se clasifica
   como ruta de archivo en su lugar.
4. **@Menciones** — tokens con forma `@handle` no precedidos inmediatamente por un
   carácter de palabra, excluyendo direcciones de correo electrónico
   (`jsmith@example.com` no produce etiqueta de mención).

**Slugificación:** cada token coincidente se normaliza para satisfacer el
`TagSchema` (`^[a-zA-Z0-9-]+$`, máx. 100 caracteres) sin modificarlo — en
minúsculas, una `@` inicial se mapea a un prefijo `at-` (de modo que `@jsmith` se
convierte en `at-jsmith` en lugar de colisionar con una etiqueta de palabra normal),
cada secuencia de otros caracteres se colapsa a un único `-`, se recortan los `-`
iniciales/finales y se trunca a 100 caracteres. Los candidatos que quedan en menos
de 2 caracteres tras la slugificación se descartan. Ejemplos:
`src/pipeline/index.ts` → `src-pipeline-index-ts`, `bhgbrain/core` →
`bhgbrain-core`, `` `useEffect` `` → `useeffect`.

**Fusión y límites:** las etiquetas auto-derivadas se deduplican y se unen con las
etiquetas proporcionadas por el llamador (`etiquetas del llamador ∪ etiquetas
automáticas`, las del llamador siempre primero), luego se recortan al límite
existente de 20 etiquetas por memoria — el recorte siempre elimina primero las
etiquetas auto-derivadas, nunca una proporcionada por el llamador. En `UPDATE`, las
etiquetas auto-derivadas fluyen hacia la fusión de etiquetas existente igual que
cualquier otra etiqueta candidata.

| Campo de configuración | Predeterminado | Significado |
|---|---|---|
| `pipeline.auto_tag_enabled` | `true` | Interruptor de apagado. `false` restaura exactamente el comportamiento previo a esta función: las etiquetas candidatas son exactamente la entrada `tags` proporcionada por el llamador. |
| `pipeline.auto_tag_max_per_memory` | `6` | Límite superior de etiquetas auto-derivadas añadidas por memoria, aplicado antes de fusionar con las etiquetas proporcionadas por el llamador. |

Sin cambios de esquema ni de almacenamiento: las etiquetas auto-derivadas se
almacenan como entradas ordinarias en el arreglo `tags` — misma columna, misma
ponderación 2× de texto completo, mismo push-down del filtro `tags` en
`recall`/`search`. Tanto `import` como `remember` pasan por el mismo pipeline de
escritura, así que ambos se benefician sin conexión adicional.

**Imprecisión conocida:** la extracción basada en patrones ocasionalmente etiqueta
prosa capitalizada ordinaria o nombres de marca que resultan tener forma
camelCase/PascalCase (p. ej. `GitHub` → `github`) — esto se acepta como inherente a
un extractor determinista v1, no como comprensión semántica; usa la acción `remove`
de la herramienta `tag` para corregir casos atípicos, o establece
`pipeline.auto_tag_enabled: false` para deshabilitar la extracción por completo.

---

### Procedencia del Contenido

Los campos `origin`/`confidence` de `remember` permiten registrar *de dónde proviene
el contenido de una memoria* y *cuánto confiar en él* — algo distinto de
`embedding_model` (ver [Migración de Modelo de
Embedding](#migración-de-modelo-de-embedding)), que registra qué modelo de
embeddings produjo el *vector*, no de dónde proviene la afirmación.

- **`origin`** (`{ session_id?, tool?, repo?, branch? }`, todos los campos strings
  libres opcionales) identifica la sesión/herramienta/repositorio/rama que produjo
  una memoria. `null` cuando el llamador no proporciona nada — el caso común, y
  siempre el caso para memorias escritas antes de que existiera este campo. No se
  deriva automáticamente del transporte MCP: no existe una identidad
  estandarizada de sesión/herramienta entre clientes (Claude CLI, Codex, Gemini,
  ...), por lo que esto es exclusivamente proporcionado por el llamador.
- **`confidence`** (`number`, `[0, 1]`) es cuánto confiar en el contenido de una
  memoria. Cuando una llamada a `remember` lo omite, toma el valor predeterminado
  por `source` de `pipeline.default_confidence` (configuración, predeterminados
  `cli: 1.0, api: 1.0, agent: 0.7, import: 0.5`) — una afirmación explícita del
  usuario obtiene confianza total por defecto, una inferencia de un agente obtiene
  menos por defecto. En un `UPDATE` de deduplicación, `confidence` se fusiona vía
  `max(existente, entrante)` (una segunda confirmación nunca reduce la confianza,
  la misma política que `importance`); `origin` solo se reemplaza cuando la llamada
  entrante proporciona uno, de lo contrario se conserva el `origin` existente.

Ambos campos se exponen en cada ruta de lectura que ya devuelve registros de
memoria — `recall`, `search`, `memory://{id}`, `memory://list` — sin nueva
herramienta ni recurso. Ejemplo de llamada a `remember`:

```json
{
  "content": "The user said the deploy window is Tuesdays 2-4pm UTC.",
  "origin": { "session_id": "sess-abc123", "tool": "claude-code", "repo": "BHGBrain", "branch": "main" },
  "confidence": 1.0
}
```

| Campo de configuración | Predeterminado | Significado |
|---|---|---|
| `pipeline.default_confidence.cli` | `1.0` | `confidence` predeterminada para escrituras `source: "cli"` que lo omiten. |
| `pipeline.default_confidence.api` | `1.0` | `confidence` predeterminada para escrituras `source: "api"` que lo omiten. |
| `pipeline.default_confidence.agent` | `0.7` | `confidence` predeterminada para escrituras `source: "agent"` que lo omiten. |
| `pipeline.default_confidence.import` | `0.5` | `confidence` predeterminada para escrituras `source: "import"` que lo omiten. |

---

### Normalización de Contenido

Antes de calcular el checksum, embeder o almacenar, todo el contenido pasa por el pipeline de normalización:

1. **Eliminación de caracteres de control:** Los caracteres de control ASCII (0x00–0x08, 0x0B, 0x0C, 0x0E–0x1F, 0x7F) se eliminan. El salto de línea (0x0A) y el retorno de carro (0x0D) se preservan.

2. **Normalización CRLF:** `\r\n` → `\n`

3. **Eliminación de espacios en blanco al final de línea:** Los espacios y tabulaciones al final de las líneas se eliminan.

4. **Colapso de líneas en blanco excesivas:** Tres o más saltos de línea consecutivos se colapsan a dos.

5. **Recorte de espacios en blanco iniciales/finales:** La cadena completa se recorta.

6. **Detección de secretos:** Antes del almacenamiento, el contenido se verifica contra patrones para formatos comunes de credenciales:
   - `api_key=...`, `secret=...`, `token=...`, `password=...`
   - IDs de clave de acceso AWS (`AKIA...`)
   - Tokens de acceso personal de GitHub (`ghp_...`)
   - Claves API de OpenAI (`sk-...`)
   - Claves privadas PEM (`-----BEGIN ... PRIVATE KEY-----`)

   Si se detecta un secreto, la escritura es **rechazada** con `INVALID_INPUT`:
   > `Content appears to contain credentials or secrets. Memory rejected for safety.`

7. **Generación de resumen:** La primera línea del contenido normalizado se extrae como resumen (truncado a 120 caracteres con `...` si es más larga). El resumen se almacena en SQLite y se usa para visualización ligera sin recuperar el contenido completo.

---

### Puntuación de Importancia

Cada memoria tiene un campo `importance` — un float de 0.0 a 1.0.

**Predeterminado:** `0.5` si no lo proporciona el llamador.

**Cómo se usa:**
- Durante las fusiones UPDATE de deduplicación, la importancia se establece en `max(existente, nueva)` — la importancia solo aumenta a través de fusiones.
- Los candidatos a memorias obsoletas (marcados por el paso de consolidación) deben tener `importance < 0.5` y sin categoría para ser elegibles para el paso de marcado de obsolescencia. Esto protege las memorias de alta importancia de ser marcadas como obsoletas.
- La extracción futura basada en LLM puede asignar importancia basándose en el análisis del contenido.

**Configuración de importancia:**
Pasa `importance` explícitamente en la herramienta `remember`. Los valores van de `0.0` (valor muy bajo, debe decaer agresivamente) a `1.0` (crítico, debe preservarse).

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

### Categorías — Slots de Política Persistente

Las categorías son un mecanismo de almacenamiento especial para contexto de política persistente, siempre inyectado. A diferencia de las memorias regulares (que se recuperan vía búsqueda semántica), el contenido de las categorías siempre se incluye en el payload del recurso `memory://inject`.

Las categorías están diseñadas para información que debe estar siempre presente en la ventana de contexto de la IA: valores de empresa, principios de arquitectura, estándares de codificación y políticas permanentes similares.

#### Slots de Categoría

Cada categoría se asigna a uno de cuatro slots con nombre:

| Slot | Propósito | Ejemplos |
|---|---|---|
| `company-values` | Principios básicos, cultura, voz de marca | "Priorizamos la seguridad sobre la velocidad", "Nunca almacenar PII en logs" |
| `architecture` | Arquitectura del sistema, topología de componentes, decisiones de diseño clave | Mapa de servicios, contratos de API, elecciones tecnológicas |
| `coding-requirements` | Estándares de codificación, convenciones, patrones requeridos | "Siempre usar async/await", "Usar Zod para toda validación", convenciones de nombres |
| `custom` | Cualquier otra cosa que justifique contexto siempre activo | Reglas específicas del proyecto, guías de desambiguación, mapas de entidades |

#### Comportamiento de las Categorías

- Las categorías son **siempre T0** — nunca expiran, nunca decaen y el sistema de retención no puede limpiarlas.
- El contenido de las categorías se almacena como texto completo en SQLite (no se embede en Qdrant).
- En el payload `memory://inject`, el contenido de las categorías se antepone antes que cualquier memoria regular.
- Las categorías admiten revisiones — cuando actualizas una categoría con `category set`, el contador `revision` se incrementa.
- Los nombres de categoría deben ser únicos. Puedes tener múltiples categorías por slot (p.ej., `"api-contracts"` y `"database-schema"` ambas en el slot `"architecture"`).
- El contenido de las categorías puede tener hasta 100.000 caracteres.

#### Gestión de Categorías

```json
// Listar todas las categorías
{ "action": "list" }

// Obtener una categoría específica
{ "action": "get", "name": "api-contracts" }

// Crear o actualizar una categoría
{
  "action": "set",
  "name": "coding-standards",
  "slot": "coding-requirements",
  "content": "## Coding Standards\n\n- Use TypeScript strict mode\n- All functions must have JSDoc comments\n- Tests required for all public APIs"
}

// Eliminar una categoría
{ "action": "delete", "name": "coding-standards" }
```

---

### Decaimiento, Limpieza y Archivado

#### Limpieza en Segundo Plano

El servidor ejecuta un trabajo de limpieza programado (por defecto: diariamente a las 2:00 AM UTC, configurable vía `retention.cleanup_schedule` como expresión cron; desactivable con `retention.scheduled_cleanup_enabled: false`). Se ejecuta por el mismo camino de código que el comando manual `bhgbrain gc`, por lo que las ejecuciones programadas y manuales se comportan de forma idéntica.

**Fases de limpieza:**

1. **Identificar memorias expiradas:** Consultar SQLite para todas las memorias donde `decay_eligible = true` Y `expires_at < now()`. Solo `T2`/`T3` son elegibles para archivar-y-eliminar directamente:
   - `T0` siempre se excluye (T0 nunca es elegible para decaimiento).
   - `T1` nunca se elimina directamente. Las memorias `T1` expiradas o con `review_due` vencido se muestran como **candidatas de revisión** en el resultado de GC, para que un operador decida si promoverlas, volver a guardarlas o eliminarlas manualmente — o, vía MCP, listarlas con `review_list` y disposicionarlas con la herramienta `review` (`action: "keep"` / `"archive"`; ver [Referencia de Herramientas MCP](#referencia-de-herramientas-mcp)).

2. **Archivar antes de eliminar (si está habilitado):** Para cada candidata `T2`/`T3`, se escribe un registro de resumen en la tabla `memory_archive` y se registra un evento de auditoría `ARCHIVE` distinto:

   ```sql
   memory_archive {
     id            INTEGER (autoincrement)
     memory_id     TEXT    -- UUID de la memoria original
     summary       TEXT    -- el texto de resumen de la memoria
     tier          TEXT    -- nivel en el que estaba cuando se eliminó
     namespace     TEXT    -- namespace al que pertenecía
     created_at    TEXT    -- marca de tiempo de creación original
     expired_at    TEXT    -- cuando se ejecutó la limpieza
     access_count  INTEGER -- total de accesos durante su vida útil
     tags          TEXT    -- array JSON de etiquetas
   }
   ```

   Si el archivado de una memoria falla, esa memoria se omite de la eliminación (nunca se elimina sin un registro de archivo duradero cuando el archivado está habilitado) y la ejecución se reporta como degradada en lugar de abortar o lanzar un error.

3. **Eliminar de Qdrant:** Eliminar en lote todos los IDs de puntos expirados de sus respectivas colecciones de Qdrant.

4. **Eliminar de SQLite:** Eliminar filas expiradas de las tablas `memories` y `memories_fts`.

5. **Log de auditoría:** Cada eliminación confirmada se registra en la tabla `audit_log` con `operation: FORGET` y `client_id: "system"`. El archivado, la promoción, la revisión T0 y la restauración de archivo obtienen cada uno su propio código de operación distinto (`ARCHIVE`, `PROMOTE`, `REVISE`, `RESTORE`) en lugar de mezclarse en entradas genéricas `ADD`/`UPDATE`/`FORGET` — cada evento de transición de ciclo de vida lleva en la columna `details` una carga JSON `{memory_id, prior_tier, new_tier, actor, timestamp, action}`.

6. **Compactación (dirigida por umbral, no por eliminación):** Para cada par namespace/colección del que esta ejecución eliminó memorias, una vez que la proporción de vectores eliminados supera `retention.compaction_deleted_threshold`, la ejecución impulsa al optimizador de segmentos de Qdrant a recuperar espacio vía `optimizers_config.deleted_threshold`.

7. **Poda de tablas de historial:** `audit_log` (las `retention.audit_log_max_entries` filas más recientes, por marca de tiempo) y `memory_revisions` (las `retention.revisions_per_memory_max` revisiones más altas por memoria) se recortan a sus límites configurados — ambas tablas de solo inserción crecerían indefinidamente en caso contrario. Cualquiera de los dos límites en `null` desactiva su poda. Se omite por completo en una ejecución en seco. Los recuentos podados se reportan como `audit_pruned`/`revisions_pruned` en el resultado del GC y se registran en el evento `retention_gc`.

8. **Volcado:** SQLite se vuelca atómicamente a disco después de todas las eliminaciones.

9. **Señal de salud:** Si algún paso de archivado o eliminación falla a mitad de camino, el resultado de la ejecución se persiste y aparece como un componente `retention` degradado en `health://status` hasta la próxima ejecución de GC limpia.

Una ejecución de GC — manual o programada — nunca lanza un error a quien la invoca: los fallos inesperados se capturan, el bloqueo de ciclo de vida en curso siempre se libera, y el resultado se reporta como `degraded: true` con el trabajo ya completado intacto.

#### Historial de Revisiones T0

Cuando se actualiza una memoria T0 (fundacional) vía la herramienta `remember` (desencadenando la ruta de dedup UPDATE), el contenido anterior se captura en la tabla `memory_revisions` antes de aplicar la actualización:

```sql
memory_revisions {
  id         INTEGER (autoincrement)
  memory_id  TEXT    -- el UUID de la memoria T0
  revision   INTEGER -- número de revisión incremental
  content    TEXT    -- contenido previo completo
  updated_at TEXT    -- cuándo ocurrió la actualización
  updated_by TEXT    -- client_id que realizó la actualización
}
```

Solo las memorias T0 tienen historial de revisiones. El embedding vectorial en Qdrant siempre refleja solo el contenido actual.

El historial de revisiones se puede leer con la herramienta `revisions_list` o el recurso `memory://{id}/revisions`, más reciente primero. `revisions` (`action: "revert"`) restaura el contenido de una memoria a una revisión anterior elegida — re-generando el embedding, re-insertando el vector, y anexando (sin reescribir) el propio revert como una nueva entrada del historial — y registra un evento de auditoría `REVISE` con la revisión de origen. Vea [Referencia de Herramientas MCP](#referencia-de-herramientas-mcp) y [Recursos MCP](#recursos-mcp).

#### Marcado de Obsolescencia (Paso de Consolidación)

El comando `bhgbrain gc --consolidate` (o `RetentionService.runConsolidation()`) realiza un segundo paso que marca memorias como candidatas **obsoletas**:

- Cualquier memoria a la que no se haya accedido en los últimos `retention.decay_after_days` (por defecto 180) días se marca como candidata obsoleta.
- Solo las memorias con `importance < 0.5` y sin categoría son elegibles.
- Las memorias obsoletas no se eliminan inmediatamente; se convierten en candidatas para el siguiente ciclo de limpieza GC.

#### Búsqueda y Restauración de Archivo

Las memorias eliminadas (cuando `archive_before_delete: true`) pueden inspeccionarse y restaurarse desde la CLI:

```bash
bhgbrain archive list                 # Listar resúmenes de memorias archivadas (eliminadas)
bhgbrain archive search <query>       # Buscar en el archivo por texto
bhgbrain archive restore <memory_id>  # Restaurar una memoria archivada
```

**Semántica de restauración:** Una memoria restaurada se recrea como una **nueva** memoria (en su nivel original) a partir del texto de resumen archivado. El contenido original (si es más largo que el resumen) no puede recuperarse — el archivo almacena solo el resumen de 120 caracteres. La memoria restaurada recibe marcas de tiempo nuevas y un nuevo UUID, y se re-embede en Qdrant. El `archive restore` de la CLI además elimina la fila de archivo tras restaurar.

Los clientes MCP tienen una ruta equivalente: el parámetro `include_archived` de la herramienta `search` encuentra memorias archivadas por coincidencia de términos en resumen/etiquetas — cada término de la consulta separado por espacios debe coincidir de forma independiente con el resumen conservado o las etiquetas (marcadas con `archived: true`, nunca registradas como acceso) — y la acción `restore` de la herramienta `review` recrea una memoria activa a partir de un registro archivado — etiquetada como `restored-from-archive`, con la fila de archivo **conservada** (a diferencia de la ruta de la CLI) para que su origen siga siendo inspeccionable. Vea [Referencia de Herramientas MCP](#referencia-de-herramientas-mcp).

---

### Destilación de Memoria

<a id="destilación-de-memoria"></a>

Un trabajo "de sueño" programado que convierte clústeres de memorias episódicas
`T2`/`T3` relacionadas y aún activas en una única memoria semántica `T1` duradera —
p. ej., cinco memorias separadas como "desplegado vía GitHub Actions", "CI cambiado
a Actions", "runner de Actions fijado a node20" se convierten en una memoria:
"desplegamos vía GitHub Actions." **Desactivada por defecto**
(`retention.distillation.enabled: false`) — esta es la única función de BHGBrain
que realiza una llamada LLM saliente, y archivar las fuentes pierde su contenido
completo de forma irreversible, por lo que requiere una activación deliberada.

**Cómo activarla:**

1. Establecer `retention.distillation.enabled: true` en `config.json`.
2. Aprovisionar una clave API de extracción: `pipeline.extraction_model_env`
   (por defecto `BHGBRAIN_EXTRACTION_API_KEY`) debe apuntar a una variable de
   entorno establecida — no se introduce ninguna variable de entorno nueva;
   la destilación reutiliza la misma clave ya documentada para
   `pipeline.extraction_enabled` y `search.rerank`.

**Cómo funciona (en cada ejecución programada, o con `bhgbrain distill`):**

1. **Agrupar (clustering):** Para cada namespace/colección con memorias
   episódicas `T2`/`T3`, se obtienen sus vectores de Qdrant y se unen mediante
   union-find codicioso las memorias cuya similitud coseno sea
   `≥ retention.distillation.similarity_threshold` (por defecto `0.85`) en
   componentes conexas. Los clústeres más pequeños que `min_cluster_size`
   (por defecto `3`) se dejan intactos; los más grandes que `max_cluster_size`
   (por defecto `20`) se dividen en bloques de ese tamaño. Como máximo
   `max_clusters_per_run` (por defecto `10`) clústeres — los más grandes
   primero — se procesan por ejecución.
2. **Destilar:** Para cada clúster calificado, el contenido de sus miembros
   (del más antiguo al más reciente) se envía al `pipeline.extraction_model`
   configurado en una única llamada de chat-completion, solicitando un único
   hecho consolidado. Ante fuentes contradictorias, el prompt pide al modelo
   preferir la actualizada más recientemente — una mitigación, no detección
   de contradicción basada en entailment. Un clúster se **omite** (nunca un
   fallo duro del trabajo) cuando no hay clave API configurada o la llamada
   LLM falla; las omisiones se cuentan por motivo (`no_key` / `llm_error`).
3. **Escribir:** El hecho consolidado se escribe a través de la misma
   pipeline de escritura de `remember` que atraviesa cualquier otra memoria —
   deduplicación por checksum, embedding, registro de auditoría — con
   `source: "distillation"`, `type: "semantic"`, `retention_tier: "T1"`, y
   `derived_from` establecido con los IDs de las memorias fuente del clúster.
   Un clúster que se vuelve a formar tras una ejecución de destilación previa
   **actualiza** la memoria destilada anterior (vía la ruta de dedup normal)
   en lugar de crear un duplicado.
4. **Archivar fuentes:** Solo después de confirmar que la memoria destilada se
   escribió de forma duradera se archivan y eliminan las memorias fuente del
   clúster mediante la misma ruta `memory_archive` que usa GC, con una entrada
   de auditoría `DISTILL` dedicada (`action: "distill"`) que referencia tanto
   el ID de la nueva memoria como los IDs de las fuentes archivadas. Si el
   archivado/eliminación falla tras una escritura destilada exitosa, esta
   escritura **no** se revierte — las fuentes quedan activas y la ejecución
   se reporta como degradada (una fuente que sigue activa no es un problema:
   una ejecución posterior puede volver a agruparla, y la ruta de dedup
   actualiza en vez de duplicar).

```bash
bhgbrain distill                      # Ejecutar destilación
bhgbrain distill --dry-run            # Mostrar clústeres candidatos (IDs + resúmenes) sin llamar al LLM ni escribir/archivar nada
```

El campo `retention.distillation` de `health://status` reporta `last_run_at`,
`last_run_degraded`, y contadores acumulados `distilled_total`/`skipped_total`, y
los contadores/histogramas `bhgbrain_distill_*` siguen la misma convención de
nombres que `bhgbrain_gc_*` (ver [Salud y Métricas](#salud-y-métricas)).

---

### Advertencias de Expiración Anticipada

Las memorias que se acercan a la expiración (dentro de `retention.pre_expiry_warning_days` días, por defecto 7) se marcan en los resultados de búsqueda:

```json
{
  "id": "...",
  "content": "...",
  "retention_tier": "T2",
  "expires_at": "2026-03-22T12:00:00Z",
  "expiring_soon": true
}
```

El indicador `expiring_soon` aparece en:
- Resultados de `recall`
- Resultados de `search`
- El payload del recurso `memory://inject`

Esto permite a los agentes de IA notar cuándo las memorias están a punto de expirar y decidir si promoverlas (re-guardando con un `retention_tier: "T1"` o `"T0"` explícito).

---

### Límites de Recursos y Presupuestos de Capacidad

BHGBrain monitoriza la capacidad y muestra advertencias a través del sistema de salud:

| Límite | Clave de Config | Predeterminado | Comportamiento al excederse |
|---|---|---|---|
| Máximo de memorias totales | `retention.max_memories` | 500.000 | El estado de salud informa `degraded`; el trabajo de limpieza prioriza la limpieza |
| Tamaño máximo de BD | `retention.max_db_size_gb` | 2 GB | El estado de salud informa `degraded` (monitorizado, no aplicado) |
| Umbral de advertencia | `retention.warn_at_percent` | 80% | El estado de salud informa `degraded` cuando `count > max_memories * 0.8` |
| Presupuesto T1 | `retention.tier_budgets.T1` | 100.000 | El estado de salud informa `over_capacity: true`; el componente de retención se degrada |
| Presupuesto T2 | `retention.tier_budgets.T2` | 200.000 | Igual |
| Presupuesto T3 | `retention.tier_budgets.T3` | 200.000 | Igual |

T0 no tiene presupuesto de capacidad. El conocimiento fundacional siempre debe preservarse.

El campo `retention.over_capacity` del endpoint de salud es `true` si se supera cualquier presupuesto configurado. El objeto `retention.counts_by_tier` muestra el recuento actual en cada nivel, que puedes comparar con tus presupuestos configurados.

---

## Búsqueda

BHGBrain admite tres modos de búsqueda que pueden usarse de forma independiente o combinada.

### Búsqueda Semántica

La búsqueda semántica usa embeddings de OpenAI y similitud vectorial de Qdrant (distancia coseno) para encontrar memorias conceptualmente similares a la consulta — incluso si usan palabras diferentes.

**Cómo funciona:**
1. La cadena de consulta se embede usando el mismo modelo que las memorias almacenadas (`text-embedding-3-small`, 1536 dimensiones).
2. Se consulta a Qdrant por los vecinos más cercanos en la colección objetivo.
3. Qdrant aplica filtros de payload para excluir memorias expiradas: solo se devuelven memorias donde `decay_eligible = false` (T0/T1) O `expires_at > now()`.
4. Los resultados se ordenan por puntuación de similitud coseno (0.0–1.0, mayor es más similar).
5. Los metadatos de acceso se actualizan para cada memoria devuelta (access_count++, last_accessed, restablecimiento de expiración de ventana deslizante).

**Cuándo usar:** Consultas conceptuales, preguntas sobre cómo funciona algo, recuperar decisiones arquitectónicas sin conocer palabras clave exactas.

**Requisitos:** Requiere que el proveedor de embeddings esté en buen estado. Devuelve el error `EMBEDDING_UNAVAILABLE` si OpenAI no es accesible.

```json
// Búsqueda semántica vía la herramienta search
{
  "query": "how does authentication work",
  "mode": "semantic",
  "namespace": "global",
  "limit": 10
}
```

---

### Búsqueda de Texto Completo

La búsqueda de texto completo usa un índice FTS5 real de SQLite para encontrar memorias que contienen palabras o frases específicas, con lematización (stemming) en inglés y ranking de relevancia BM25.

**Cómo funciona:**
1. La consulta se divide en términos en minúsculas.
2. Cada término se compara como una frase literal con la tabla virtual FTS5 `memories_fts` (columnas `content`/`summary`/`tags`, tokenizador `porter unicode61`), unidos con `AND` — cada término debe coincidir, y la sintaxis de FTS5 incrustada en un término (`NEAR`, `*`, paréntesis, `AND`/`OR`, filtros de columna) se trata como texto literal inerte en lugar de interpretarse como un operador.
3. El tokenizador `porter` aplica lematización tanto al índice como a la consulta, de modo que un término de consulta coincide con otras formas flexionadas de la misma palabra (p. ej., "runs" coincide con "running"; "deploy" coincide con "deployed") — no solo subcadenas exactas.
4. Los resultados se ordenan con `bm25()`, ponderando las coincidencias en `summary` y `tags` 2x por encima de las coincidencias en `content` (reflejando la ponderación por frecuencia de términos previa a FTS5).
5. Las memorias archivadas se excluyen (la tabla FTS se mantiene sincronizada con la tabla principal de memorias — las filas archivadas se eliminan de FTS).
6. Los metadatos de acceso se actualizan para los resultados devueltos.

**Alternativa (fallback):** si la compilación de SQLite en ejecución no tiene el módulo `fts5` compilado (verificado mediante una prueba de capacidad al inicio, no asumido), la búsqueda de texto completo recurre a un comparador `LIKE '%term%'` heredado con un rango de frecuencia de términos hecho a mano en lugar de fallar. Esto es visible, no silencioso: el componente `sqlite` de `health://status` lleva un `message`, y se registra una advertencia `fts5_unavailable` una vez al inicio. Ver [Endpoints de Salud](#endpoints-de-salud).

**Cuándo usar:** Búsquedas exactas de palabras clave, búsqueda de identificadores específicos (IDs de memoria, nombres de proyectos, nombres de sistemas), cuando conoces la terminología exacta utilizada.

**Requisitos:** Funciona incluso cuando el proveedor de embeddings no está disponible (no se necesita Qdrant para texto completo).

```json
// Búsqueda de texto completo vía la herramienta search
{
  "query": "JIRA-1234 authentication",
  "mode": "fulltext",
  "namespace": "global",
  "limit": 10
}
```

---

### Búsqueda Híbrida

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

La búsqueda híbrida combina resultados semánticos y de texto completo usando **Reciprocal Rank Fusion (RRF)**, un algoritmo de fusión basado en rangos que es robusto a las diferencias de escala de puntuación entre los dos sistemas de recuperación.

**Cómo funciona:**
1. Tanto la búsqueda semántica como la de texto completo se ejecutan de forma independiente (en paralelo donde sea posible).
2. Cada método recupera hasta `limit * 2` candidatos.
3. La fusión RRF combina las listas ordenadas:

   ```
   RRF_score(item) = (semantic_weight / (K + semantic_rank))
                   + (fulltext_weight  / (K + fulltext_rank))
   ```
   
   Donde `K = 60` (constante RRF estándar), `semantic_weight = 0.7`, `fulltext_weight = 0.3` (configurable vía `search.hybrid_weights`).

4. Los elementos que aparecen en solo una lista reciben `0` de contribución de la otra.
5. La lista fusionada se ordena por puntuación RRF (descendente).
6. El **ranking compuesto** (ver más abajo) se aplica a los resultados de cada modo, incluida esta puntuación RRF, y la lista se reordena por la puntuación compuesta.
7. Se devuelven los `limit` resultados superiores.

**Degradación elegante:** Si el proveedor de embeddings no está disponible, la búsqueda híbrida silenciosamente recurre a resultados solo de texto completo en lugar de devolver un error.

**Cuándo usar:** Por defecto para la mayoría de las consultas — la búsqueda híbrida proporciona el mejor recall porque una memoria puede ser devuelta por coincidencia semántica aunque las palabras clave no coincidan, o por texto completo aunque el embedding esté ligeramente desviado.

```json
// Búsqueda híbrida (modo predeterminado)
{
  "query": "authentication JWT expiry",
  "mode": "hybrid",
  "namespace": "global",
  "limit": 10
}
```

---

### Ranking Compuesto

Cada modo de búsqueda (`semantic`, `fulltext`, `hybrid`) ordena sus resultados por una puntuación compuesta en lugar de solo por relevancia. La relevancia (similitud coseno, rango FTS o puntuación RRF, según el modo) se multiplica por un **prior** derivado de señales que cada memoria ya posee — `importance`, `access_count` y qué tan recientemente se actualizó — de modo que una memoria confirmada como útil muchas veces, marcada como importante, o editada recientemente supera a un duplicado obsoleto igualmente relevante.

```
final_score = relevance x (w_base + w_importance x importance + w_access x log1p(access_count) / log1p(access_norm))
                        x exp(-decay_per_day[tier] x age_days)
```

- `w_base` es fijo en `1.0` y no es configurable.
- `age_days` se mide desde `updated_at`, así que un `UPDATE` reinicia la antigüedad efectiva de una memoria — una memoria recién editada vuelve a ser "joven".
- Las memorias `T0` tienen un `decay_per_day` de `0` por defecto y por lo tanto nunca decaen, dando al conocimiento fundacional una ventaja duradera (esto reemplaza el antiguo impulso plano de `+0.1` para T0).
- La frecuencia de acceso se amortigua logarítmicamente (`log1p`) para que un puñado de accesos adicionales no pueda dominar el orden, y se normaliza mediante `access_norm` (predeterminado `50`) para que el término de acceso permanezca en una escala comparable al término de importancia.

**Configuración** (`search.ranking` en `config.json`, ver [Configuración](#configuración)):

| Campo | Predeterminado | Significado |
|---|---|---|
| `enabled` | `true` | Establecer en `false` para desactivar el ranking compuesto por completo y restaurar el orden por relevancia pura. |
| `w_importance` | `0.3` | Peso aplicado a la `importance` (0–1) de una memoria. |
| `w_access` | `0.2` | Peso aplicado al conteo de accesos amortiguado logarítmicamente. |
| `access_norm` | `50` | Normaliza el término de conteo de accesos; valores más altos requieren más accesos para alcanzar el mismo impulso. |
| `decay_per_day.T0` / `T1` / `T2` / `T3` | `0` / `0.002` / `0.008` / `0.02` | Tasa de decadencia exponencial por nivel aplicada a `age_days`. El predeterminado de `T2` da una vida media de aproximadamente 87 días, alineada con su TTL de 90 días. |

**Lo que el ranking compuesto *no* afecta:** los campos crudos `semantic_score` y `fulltext_score` de cada resultado, y el campo al que se aplica el umbral `min_score` de `recall` (`semantic_score`) — ver [Recall vs Search](#recall-vs-search--diferencias). El ranking compuesto cambia el *orden* de los resultados, nunca qué memorias superan el filtro `min_score`.

---

### Rerank

`recall` admite una etapa opcional que vuelve a puntuar su pool de candidatos con un juicio de relevancia del LLM antes del filtrado por `min_score` y el corte a `limit`. Tanto el ranking compuesto como el MMR (arriba) derivan su orden completamente del embedding de la consulta — un proxy tosco que reduce de forma fiable el campo a un top-20 plausible, pero que frecuentemente ordena mal ese top-20. El rerank invierte una llamada adicional al LLM por cada `recall` para juzgar juntos la consulta y el *texto* de cada candidato, a costa de latencia adicional.

**Deshabilitado por defecto.** Las instalaciones estándar nunca hacen la llamada adicional — `recall` permanece exactamente igual hasta que se establece `search.rerank.enabled: true`.

**Orden de la canalización de ranking:** relevancia → prior compuesto → reordenamiento de diversidad MMR → **rerank** (solo `recall`) → filtrado por `min_score` y corte a `limit`.

**Cómo funciona:**
1. Cuando está activo, `recall` amplía su pool de candidatos obtenidos a al menos `search.rerank.candidate_pool`.
2. Los `candidate_pool` candidatos principales (según su puntuación previa al rerank) se envían al LLM configurado en una sola llamada agrupada, junto con el texto de la consulta.
3. El LLM devuelve un juicio de relevancia en `[0, 1]` por candidato. El `score` de cada candidato puntuado con éxito se reemplaza por el juicio recortado (su valor bruto también se expone como `rerank_score` en el resultado), y la lista completa se reordena según el nuevo `score`.
4. Cualquier candidato que la respuesta omita, o que no se pueda parsear, conserva su puntuación previa al rerank en lugar de ser descartado.
5. `min_score` y `limit` se aplican después exactamente igual que antes — `min_score` está calibrado contra `semantic_score`, que el rerank nunca toca, por lo que el filtrado y la pertenencia de resultados no se ven afectados por si el rerank se ejecutó o no.

**El fallo siempre degrada con elegancia:** un error del proveedor, un timeout o una respuesta malformada degradan al orden previo al rerank — `recall` nunca falla porque el rerank haya fallado. La degradación es observable mediante el contador de métrica `search_rerank_degraded` y un log de advertencia estructurado `rerank_degraded`.

**Limitado únicamente a `recall`:** `search` y `memory://inject`/`memory://inject/{hint}` no se ven afectados por la configuración de `search.rerank` en esta versión.

**Configuración** (`search.rerank` en `config.json`, ver [Configuración](#configuración)):

| Campo | Predeterminado | Significado |
|---|---|---|
| `enabled` | `false` | Establecer `true` para activar la etapa de rerank en `recall`. |
| `provider` | `"openai"` | Proveedor de rerank. Actualmente el único valor soportado. |
| `candidate_pool` | `20` | Cuántos de los candidatos ya rankeados de `recall` se envían al LLM por llamada, `1`-`50`. |
| `model` | `"gpt-4o-mini"` | Modelo de chat-completions usado para puntuar. |
| `model_env` | `"BHGBRAIN_RERANK_API_KEY"` | Nombre de la variable de entorno con la clave API. **Sin respaldo** a `OPENAI_API_KEY` — ver [Variables de Entorno](#variables-de-entorno). |
| `timeout_ms` | `3000` | Timeout de la solicitud; un timeout degrada al orden previo al rerank como cualquier otro fallo. |

**Independiente de la canalización de extracción:** el rerank resuelve su propio `search.rerank.model`/`model_env` y nunca lee `pipeline.extraction_model`/`extraction_model_env` — funciona sin importar si `pipeline.extraction_enabled` está activo.

---

### Reordenamiento por Diversidad MMR

`recall` y `search` (en los modos `semantic` e `hybrid`) aplican un paso de reordenamiento adicional después del ranking compuesto: **Maximal Marginal Relevance (MMR)**. El ranking compuesto por sí solo aún puede devolver un top-K dominado por varias memorias casi duplicadas — dos hechos con una similitud coseno de 0.85, por ejemplo, ambos sobreviven a la deduplicación en tiempo de escritura (que solo colapsa ≥ 0.92) y ambos terminan cerca de la cima juntos. MMR intercambia una cantidad configurable de relevancia mejor clasificada por diversidad, de modo que la página devuelta gaste sus posiciones en hechos *distintos* en lugar de repetidos.

**Orden del pipeline de ranking:** relevancia (coseno / rango FTS / RRF) → prior compuesto (importancia/acceso/decadencia) → **reordenamiento por diversidad MMR** → filtrado posterior por `min_score` / tipo / etiquetas y truncamiento al `limit` del llamador.

**Cómo funciona:**
1. `recall`/`search` obtienen un grupo de candidatos más amplio que `limit`, para que exista margen real de diversificación.
2. El puntaje compuesto de cada candidato se normaliza min-max sobre el grupo obtenido, de modo que `lambda` significa lo mismo sin importar si los puntajes del grupo están a escala de coseno (modo semántico) o a escala RRF (modo híbrido, típicamente dos órdenes de magnitud menor).
3. Comenzando desde el candidato mejor puntuado, MMR selecciona voraz mente el siguiente candidato que maximiza `lambda * relevancia_normalizada - (1 - lambda) * similitud_máxima_con_ya_seleccionados`, donde la similitud es la similitud coseno con cada candidato ya seleccionado que tenga un vector.
4. Esto es un **reordenamiento del grupo completo, nunca un truncamiento** — todo candidato obtenido sigue presente después, solo reordenado. `min_score`, el filtrado por tipo/etiquetas y el truncamiento a `limit` se ejecutan todos después, sin cambios en su mecanismo, por lo que un umbral `min_score` nunca puede devolver menos resultados de los debidos solo porque MMR se ejecutó antes.
5. Los candidatos sin vector (por ejemplo, una coincidencia solo de texto completo en modo híbrido) nunca son penalizados ni pueden penalizar a otros — aportan una similitud de `0`.

**El modo de texto completo no se ve afectado:** `mode: 'fulltext'` no lleva vectores contra los cuales diversificar, así que MMR nunca se ejecuta, sin importar `search.mmr.enabled`.

**Configuración** (`search.mmr` en `config.json`, ver [Configuración](#configuración)):

| Campo | Predeterminado | Significado |
|---|---|---|
| `enabled` | `true` | Establecer `false` para deshabilitar MMR completamente y restaurar exactamente el orden por relevancia compuesta pura. |
| `lambda` | `0.7` | Compromiso entre relevancia y diversidad, `0`–`1`. Cerca de `1` se aproxima al orden por relevancia compuesta pura; cerca de `0` favorece la disimilitud entre candidatos por encima de la relevancia. |
| `candidate_pool_multiplier` | `3` | Amplía el grupo obtenido del almacén a `limit * candidate_pool_multiplier` cuando MMR es elegible, dando margen real de diversificación más allá del `limit` del llamador. |
| `candidate_pool_cap` | `50` | Límite superior del tamaño del grupo ampliado, independientemente de `limit * candidate_pool_multiplier`. |

**No es lo mismo que la supresión de casi-duplicados de `memory://inject/{hint}`:** esa plantilla de recurso (ver [Referencia de Recursos MCP](#recursos-mcp)) ya tiene su propio mecanismo de casi-duplicados, separado — un descarte por umbral duro (reutilizando `deduplication.similarity_threshold`, predeterminado `0.92`) en lugar del compromiso continuo relevancia/diversidad de MMR. Ambos son intencionalmente independientes: la configuración `search.mmr` no tiene efecto sobre `memory://inject/{hint}`, y viceversa.

---

### Expansión de Consultas Múltiples

`recall` y `search` (en los modos `semantic` e `hybrid`) incrustan y buscan más de una representación de la consulta, no solo la cadena literal. Una consulta conversacional como "cómo desplegamos" puede incrustarse lo bastante lejos de una memoria formulada como "el despliegue se ejecuta con `docker-compose up -d`" como para que la similitud coseno caiga por debajo de `min_score`, aunque la memoria responda claramente la pregunta. La expansión de consultas amplía el grupo de candidatos buscado en una sola llamada para que esa memoria siga apareciendo.

**Orden de la canalización de ranking:** expansión de consultas (incrustar/buscar variantes + fusionar) → relevancia (coseno / rango FTS / RRF) → prior compuesto → reordenamiento por diversidad MMR → filtrado posterior por `min_score`/tipo/etiquetas y truncado al `limit` del llamador. La expansión de consultas solo cambia qué candidatos entran a la canalización; cada etapa posterior permanece sin cambios en su mecanismo.

**Dos fases activables de forma independiente:**

1. **Variante sin palabras vacías (activada por defecto, sin modelo).** Junto a la consulta original, se incrusta y busca también una variante determinista con un pequeño conjunto fijo de palabras vacías en inglés eliminadas (p. ej. "how do we deploy" → "deploy"), siempre que difiera del original y no esté vacía. Una consulta compuesta solo de palabras vacías ("is it") o una que ya solo contiene palabras de contenido ("deploy production") no produce una variante adicional. Ambas incrustaciones pasan por una única llamada `embedBatch` agrupada, por lo que esta fase cuesta una consulta extra a Qdrant, no una llamada extra a la API de embeddings.
2. **Paráfrasis / HyDE con LLM (desactivada por defecto, condicionada al modelo).** Cuando `search.query_expansion.llm_paraphrase.enabled` es `true` *y* se resuelve una clave API (desde `pipeline.extraction_model_env`, con respaldo en `OPENAI_API_KEY`), una llamada de chat-completion genera de 1 a 3 variantes adicionales — ya sea paráfrasis reformuladas de la consulta (`mode: "paraphrase"`, el predeterminado) o un pasaje de respuesta hipotética para incrustar en su lugar (`mode: "hyde"`). HyDE puede mejorar el recall pero arriesga arrastrar la incrustación hacia detalles alucinados (nombres de herramientas, números) que la consulta nunca mencionó, por lo que es opcional en vez de predeterminado. Cualquier fallo — clave faltante, respuesta no-2xx, tiempo agotado — degrada silenciosamente a las variantes de la fase 1; una llamada de búsqueda nunca falla porque la generación de paráfrasis haya fallado.

**Fusión:** los candidatos de cada variante buscada se fusionan por id de memoria, conservando el score **máximo** por id (no sumado ni promediado — una memoria encontrada por dos variantes no se infla respecto a una encontrada solo por su mejor variante), y luego se trunca al `limit` del llamador antes de que continúen el scoring/ranking. Esto significa que `semantic_score` en un resultado ahora representa "el mejor score entre todas las variantes buscadas", en lugar de "el score contra la consulta literal" — un cambio en lo que representa el campo, aunque su rango numérico y su calibración frente a `min_score`/ranking compuesto permanecen sin cambios.

**No se aplica a texto completo:** el `mode: "fulltext"` independiente y la rama de texto completo de hybrid siempre buscan la única consulta original — el índice FTS5/BM25 (ver [Búsqueda de Texto Completo](#búsqueda-de-texto-completo)) aplica lematización a cada término, lo que cierra la mayor parte de la brecha de flexión para la que existe la expansión de consultas, pero no elimina las palabras vacías, por lo que una consulta compuesta solo por palabras vacías sigue sin devolver nada por la rama de texto completo.

**Configuración** (`search.query_expansion` en `config.json`, ver [Configuración](#configuración)):

| Campo | Predeterminado | Significado |
|---|---|---|
| `enabled` | `true` | Interruptor general de la función. `false` restaura exactamente el perfil de costo previo a la expansión (una incrustación por consulta). |
| `max_variants` | `2` | Límite superior del total de variantes (original + sin-palabras-vacías + LLM), independiente de `llm_paraphrase.variant_count`. Las variantes por encima del límite se descartan, no se encolan. |
| `keyword_stripped` | `true` | Activa la fase 1 (la variante determinista sin modelo). |
| `llm_paraphrase.enabled` | `false` | Activa la fase 2. Requiere una clave API resoluble o la expansión con LLM se omite silenciosamente (se registra una vez al inicio, no por cada llamada). |
| `llm_paraphrase.mode` | `"paraphrase"` | `"paraphrase"` reformula la consulta; `"hyde"` genera un pasaje de respuesta hipotética para incrustar. |
| `llm_paraphrase.variant_count` | `2` | Cuántas variantes de paráfrasis/HyDE se solicitan por llamada (1–3). |
| `llm_paraphrase.timeout_ms` | `3000` | Tiempo de espera de la solicitud de chat-completion; un tiempo agotado cuenta como fallo y degrada a la fase 1. |

---

### Recall vs Search — Diferencias

BHGBrain expone dos herramientas para la recuperación de memorias con diferentes semánticas:

| Aspecto | `recall` | `search` |
|---|---|---|
| **Propósito principal** | Recuperar memorias más relevantes para el contexto actual | Explorar e investigar el almacén de memorias |
| **Modo de búsqueda** | Siempre semántico (similitud vectorial) | Configurable: `semantic`, `fulltext` o `hybrid` (predeterminado) |
| **Límite de resultados** | 1–20 (predeterminado 5) | 1–50 (predeterminado 10) |
| **Filtrado por puntuación** | Filtro `min_score` aplicado (predeterminado 0.6) | Sin filtro de puntuación |
| **Filtrado por tipo** | Filtro `type` opcional (`episodic`/`semantic`/`procedural`) | Sin filtro de tipo |
| **Filtrado por etiquetas** | Filtro `tags` opcional (cualquier etiqueta coincidente) | Sin filtro de etiquetas |
| **Namespace** | Requerido (predeterminado `global`) | Requerido (predeterminado `global`) |
| **Colección** | Opcional — omitir para buscar en todas las colecciones | Opcional |
| **Seguimiento de accesos** | Sí — cada recall actualiza access_count y ventana deslizante | Sí — mismo comportamiento |
| **Llamador previsto** | Agentes de IA durante la ejecución de tareas | Humanos o agentes administrativos haciendo investigación |

**Filtrado por puntuación en recall:**
El parámetro `min_score` (predeterminado 0.6) actúa como una compuerta de calidad — se aplica al campo `semantic_score` (similitud coseno), no al `score` de ranking compuesto, ya que `recall` se ejecuta en modo semántico — solo se devuelven memorias con similitud coseno ≥ 0.6. Esto previene resultados irrelevantes. Puedes reducir `min_score` para recuperar más resultados a expensas de la precisión.

```json
// Ejemplo de recall — semántico, filtrado por tipo y etiquetas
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

### Filtrado

Tanto `recall` como `search` admiten alcance por namespace y colección, además de filtrado por rango temporal (`after`/`before`). `recall` además admite filtrado por tipo y etiqueta.

**Filtrado por namespace:** Siempre aplicado. Todas las búsquedas se limitan a un solo namespace. No hay búsqueda entre namespaces.

**Filtrado por colección:** Opcional. Si se omite:
- En búsqueda semántica, se busca en la colección de Qdrant `bhgbrain_{namespace}_general` (la colección predeterminada para el namespace).
- En búsqueda de texto completo, se buscan todas las memorias en el namespace independientemente de la colección.

**Filtrado por tipo (solo `recall`):** Pasa `"type": "episodic"` | `"semantic"` | `"procedural"` para restringir los resultados a un solo tipo de memoria. El filtro se empuja hacia el almacén (un filtro de payload de Qdrant en la ruta semántica, un predicado SQL en la ruta de texto completo), de modo que `limit` cuenta memorias coincidentes en lugar de gastarse en candidatos no coincidentes antes de que se aplique el filtrado. Una revalidación defensiva posterior a la recuperación sigue ejecutándose y se espera que sea un no-op en estado estable; si alguna vez elimina un resultado devuelto por el almacén, se incrementa un contador `recall_zero_after_filter` para que la inanición de filtros siga siendo observable.

**Filtrado por etiquetas (solo `recall`):** Pasa `"tags": ["auth", "security"]` para restringir los resultados a memorias que tienen al menos una de las etiquetas especificadas (coincidencia de cualquiera). Al igual que el filtrado por tipo, esto se empuja hacia el almacén en lugar de aplicarse solo después de la recuperación.

**Filtrado por rango temporal (`recall` y `search`):** Pasa `after` y/o `before` (marcas de tiempo ISO 8601) para restringir los resultados a memorias cuyo `created_at` cae dentro de la ventana solicitada — ambos límites son inclusivos, y cualquiera puede omitirse para una ventana abierta. Los límites se comparan contra `created_at` (cuándo se registró la memoria por primera vez), no contra `updated_at` (que impulsa la señal separada de decaimiento por recencia en el ranking compuesto). Al igual que tipo/etiquetas, el filtro se empuja hacia el almacén, de modo que `limit` cuenta coincidencias dentro de la ventana. Una marca de tiempo malformada o un `after` posterior a `before` se rechaza antes de consultar cualquier almacén.

---

### Umbrales de Puntuación y Ranking Compuesto

**`min_score` (solo recall):** Una puntuación mínima de similitud coseno entre 0 y 1, aplicada específicamente al campo `semantic_score` — no al `score` de ranking compuesto — ya que `recall` fija el modo semántico y el valor predeterminado de `min_score` está calibrado para un rango de similitud coseno, no para puntuaciones RRF híbridas ni para el prior compuesto. Las memorias por debajo de este umbral se excluyen de los resultados de `recall`. Predeterminado: 0.6.

**Exclusión de memorias expiradas:** El filtro de búsqueda vectorial de Qdrant excluye memorias donde `decay_eligible = true AND expires_at < now()`. Las memorias T0/T1 (decay_eligible = false) nunca son excluidas por el filtro del lado vectorial. En el lado de SQLite, el servicio de ciclo de vida re-verifica la expiración en cualquier memoria devuelta desde el almacén de vectores.

**Ranking compuesto (todos los modos):** `score` es la relevancia multiplicada por un prior de importancia, acceso y antigüedad — ver [Ranking Compuesto](#ranking-compuesto) más arriba. Las memorias T0 (fundacionales) nunca decaen por defecto, asegurando que el contenido arquitectónicamente significativo permanezca bien clasificado de forma duradera a medida que envejece.

---

## Copia de Seguridad y Restauración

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

### Creación de una Copia de Seguridad

```json
{ "action": "create" }
```

O vía CLI:
```bash
bhgbrain backup create
```

Las copias de seguridad capturan toda la base de datos SQLite (todas las memorias, categorías, colecciones, log de auditoría, revisiones y registros de archivo) como un único archivo `.bhgb` en el subdirectorio `backups/` de tu directorio de datos. La creación transmite (stream) la exportación de la base de datos a través del hashing y la escritura en disco — el uso máximo de memoria permanece acotado a un número pequeño y fijo de fragmentos independientemente del tamaño de la base de datos, en lugar de mantener toda la exportación en memoria a la vez.

**Formato del archivo de copia de seguridad:**
```
[4 bytes: longitud de cabecera (UInt32LE)]
[bytes de cabecera: cabecera JSON]
[bytes restantes: exportación de base de datos SQLite]
```

La cabecera JSON (formato versión 2) contiene:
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

`header_checksum` autentica los propios campos de la cabecera (de modo que un `memory_count`/`checksum`/campos de embedding manipulados se rechacen antes de que la restauración confíe en ellos para algo destructivo) y se verifica además del checksum del cuerpo. Las copias de seguridad versión 1 (sin `header_checksum`) siguen siendo legibles mediante un parser de compatibilidad que nunca confía destructivamente en sus campos no autenticados; cualquier otra versión se rechaza con `INVALID_INPUT` antes de que la restauración toque la base de datos activa.

**Lo que NO está en la copia de seguridad:**
- Los datos vectoriales de Qdrant **no** están incluidos. Después de restaurar desde una copia de seguridad, los vectores se reconcilian contra el drift (ver abajo) en lugar de incluirse en el archivo — esto mantiene las copias de seguridad pequeñas y portables.

**Integridad de la copia de seguridad:** tanto el checksum SHA-256 del cuerpo como el propio `header_checksum` de la cabecera se verifican antes de usar cualquier campo de la cabecera de forma destructiva. Un archivo corrompido o truncado, o uno cuya cabecera fue manipulada independientemente del cuerpo, hace que la restauración falle con `INVALID_INPUT` antes de tocar la base de datos activa.

**Confirmación duradera:** los archivos de copia de seguridad (y la imagen de base de datos restaurada) se escriben en un archivo temporal único con permisos restrictivos `0600`, se sincronizan con `fsync`, se renombran a su ubicación final, y el directorio contenedor también se sincroniza con `fsync` donde el sistema de archivos lo soporta — un fallo del proceso o del host después de que la creación de la copia de seguridad reporte éxito nunca deja un archivo parcial en la ruta final, y una escritura interrumpida nunca sobrescribe el archivo temporal en curso de otro escritor.

Los **metadatos de copia de seguridad** se rastrean en la tabla SQLite `backup_metadata` para que `backup list` pueda devolver información sobre copias de seguridad históricas.

**Retención de archivos de copia de seguridad:** después de cada `backup create` exitoso, se eliminan las copias de seguridad que superan el recuento o la antigüedad configurados (archivo y fila de metadatos juntos). Configúralo mediante `backup.retention` en `config.json`:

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

Cualquiera de los dos límites por sí solo es suficiente para eliminar una copia de seguridad; establece un límite en `null` para desactivarlo (ambos en `null` desactiva la retención por completo — no recomendado, ya que el almacenamiento de copias de seguridad crece sin límite y proporcionalmente al tamaño de la base de datos). Una copia de seguridad cuyo borrado de archivo falla se deja en los metadatos para que la siguiente pasada la reintente, en lugar de perder su rastro. Una copia de seguridad fuera de los límites cuyo archivo ya ha desaparecido tiene su fila de metadatos obsoleta limpiada y se marca por separado de un borrado real. `backup list` también marca (`missing: true`) cualquier copia de seguridad cuyo archivo haya desaparecido pero cuya fila de metadatos aún no se haya limpiado, en lugar de presentarla como una copia de seguridad restaurable.

### Listado de Copias de Seguridad

```json
{ "action": "list" }
```

Devuelve:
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

### Restauración desde una Copia de Seguridad

La restauración es una acción de operador. Con el valor predeterminado
`security.expose_admin_tools: false`, ejecútala desde la línea de comandos:

```bash
bhgbrain backup restore /home/user/.bhgbrain/backups/2026-03-15T12-00-00-000Z.bhgb
```

Cuando `security.expose_admin_tools: true` está configurado, los llamadores MCP y REST
también pueden llamar a `backup` con:

```json
{
  "action": "restore",
  "path": "/home/user/.bhgbrain/backups/2026-03-15T12-00-00-000Z.bhgb"
}
```

**Restricción de ruta:** A través de MCP y REST (cuando `security.expose_admin_tools: true`
está configurado), `path` acepta únicamente un archivo regular dentro del directorio de
copias de seguridad del servidor (`<data_dir>/backups`): ya sea un nombre de archivo
simple de `backup list` o la ruta completa que devolvió `backup create`. Las rutas que
resuelven fuera de ese directorio (incluidas mediante `..` o un enlace simbólico) o que
no son archivos regulares se rechazan con `INVALID_INPUT`
(`"Backup path must be inside the backups directory"`) sin abrir el archivo, y ese
rechazo es idéntico exista o no la ruta externa. Un archivo inexistente dentro del
directorio de copias de seguridad informa `Backup file not found`. La CLI
(`bhgbrain backup restore <path>`) está exenta: puede restaurar desde cualquier ruta
legible, de modo que un operador puede restaurar una copia de seguridad copiada desde
otro lugar.

**Proceso de restauración:**
1. Adquirir el bloqueo de restauración entre procesos (ver abajo) y validar que el archivo existe, que su versión de formato es compatible y que tanto el checksum de la cabecera como el del cuerpo coinciden.
2. Escribir la base de datos candidata en un archivo temporal y validarla *antes* de tocar la base de datos activa: abrirla, ejecutar `PRAGMA integrity_check`, confirmar que el esquema es legible y confirmar que su recuento de registros coincide con `memory_count` de la cabecera. Un candidato que falle cualquiera de estas comprobaciones deja la base de datos activa completamente intacta.
3. Hacer checkpoint y cerrar la conexión activa, renombrar el archivo de la base de datos activa *a un lado* a una ruta única de pre-restauración (no sobrescrita en el sitio), renombrar el candidato validado a su lugar, y reabrir.
4. Reverificar el recuento de registros de la base de datos reabierta. Si la activación o esta comprobación posterior a la activación falla, la imagen de pre-restauración se renombra de vuelta a su lugar y se reabre — la restauración siempre deja una base de datos funcional, activa y reabierta, nunca una intercambiada a medias o corrupta.
5. Reconciliar los vectores contra el drift real y el excedente exclusivo de vectores (ver abajo) y devolver `{ memory_count: <count>, metadata_activated: true, vector_reconciliation: {...} }`.

**La restauración es en vivo:** La base de datos restaurada está inmediatamente activa. No es necesario reiniciar el servidor. La respuesta incluye `metadata_activated: true` para confirmar esto.

**Garantía de reversión (rollback):** un fallo de restauración reportado —ya sea de la validación previa a la activación, del intercambio de archivos activo/candidato, o de la comprobación del recuento de registros posterior a la activación— siempre deja la base de datos anterior recuperable y reabierta, nunca una base de datos que falta, está a medio escribir o es silenciosamente incorrecta. El mensaje de error indica explícitamente si la base de datos anterior fue restaurada (`"...the prior database was restored and is active"`) o nunca fue tocada (`"...before any change to the active database"`).

**Exclusión entre procesos:** un archivo de bloqueo exclusivo (`<data_dir>/.restore.lock`) se mantiene durante toda la restauración, y cada mutación de SQLite (en este proceso o en otro) lo comprueba — una restauración superpuesta desde otra invocación de la CLI o proceso de servidor, o una escritura ordinaria que compite con una restauración activa, falla de forma visible con un `CONFLICT` reintentable (`"Backup restore is already active for this data directory"` o `"Storage lifecycle operation in progress: restore (held by another process)"`) en lugar de escribir en una imagen de base de datos que está a punto de ser renombrada o reemplazada.

**La reconciliación de vectores es solo por drift, está acotada y es bidireccional.** La restauración no vacía y reincrusta incondicionalmente todo el corpus: recorre en streaming cada colección de Qdrant gestionada una vez (sin almacenar nunca una colección entera en memoria) y compara el checksum de cada punto con la fila de SQLite restaurada, marcando para reincrustación solo las memorias nuevas o cuyo contenido cambió. También identifica el **excedente exclusivo de vectores** — puntos de Qdrant sin ninguna fila correspondiente en la imagen de SQLite restaurada, que quedan atrás cuando la copia de seguridad es anterior a ellos — y los elimina en lotes acotados, restringidos a los propios puntos de este dispositivo (o puntos heredados anteriores al marcado por dispositivo) para que el respaldo de búsqueda entre dispositivos legítimo de otro dispositivo nunca se toque. Un punto excedente cuya eliminación falla se deja como trabajo huérfano reintentable y mantiene `vector_reconciliation` degradado en lugar de reportarse falsamente como saludable, de modo que nunca puede reaparecer en `recall` como un respaldo de payload que no expira. Cuando el modelo/dimensiones de embedding cambiaron desde que se creó la copia de seguridad, la restauración recurre a una reconstrucción completa; cuando el estado de Qdrant simplemente no se puede *leer* (una interrupción transitoria, no un cambio de modelo), reincrusta el corpus de forma conservadora sin borrar nada, y se reporta como su propia causa `inspection-failed` en lugar de etiquetarse erróneamente como un cambio de modelo. Si la imagen restaurada sigue marcando memorias como `vector_synced = 0` aunque todos los checksums coincidan (marcas obsoletas que la copia traía), la restauración verifica esas filas contra Qdrant antes de reportar: los vectores confirmados recuperan su marca sin reincrustación, y solo un resto genuino pasa a la tarea de fondo acotada. El `unsynced_vectors` de la respuesta de restauración siempre refleja las filas que SQLite realmente mantiene sin sincronizar, nunca menos. Una vez que termina esta comprobación, se libera el bloqueo de restauración — `vector_reconciliation.state` es `"reconciled"` de inmediato si nada cambió, no queda excedente sin depurar y la verificación no dejó marcas obsoletas, o `"reconciling"` si la reincrustación del subconjunto con drift o faltante continúa en una tarea de fondo acotada (un timeout y un límite de lotes por pasada, con reintentos automáticos) o queda excedente sin depurar como trabajo reintentable, después de que la llamada ya haya devuelto la respuesta. Consulta `health://status` (`components.vector_reconciliation`) para ver cuándo termina.

---

## Salud y Métricas

### Endpoints de Salud

La salud HTTP se divide en tres para que una sonda de liveness barata y de alta
frecuencia, una comprobación de readiness acotada, y la instantánea diagnóstica
completa autenticada tengan cada una el coste y el modelo de control de acceso
adecuados (bound-qdrant-http-runtime):

```bash
GET /health/live   # sin autenticación, sin E/S de dependencias — decisiones de reinicio/liveness
GET /health/ready   # sin autenticación, comprobación de dependencias cacheada — 503 si no está listo
GET /health          # autenticado, instantánea diagnóstica completa
# o vía CLI (instantánea diagnóstica completa, igual que GET /health):
bhgbrain health
```

- **`GET /health/live`** — `{ "status": "ok", "uptime_seconds": 86400 }`. Síncrono, no
  toca ninguna dependencia (ni siquiera SQLite), por lo que se mantiene barato a
  cualquier frecuencia de sondeo. Siempre `200`. Úsalo para decisiones de reinicio del
  orquestador (es lo que sondea el propio `HEALTHCHECK` de la imagen Docker — ver
  [Docker](#docker)).
- **`GET /health/ready`** — comprueba solo las dos dependencias sin las que una
  solicitud no puede funcionar: SQLite (un `SELECT 1` local) y Qdrant (una sonda
  vectorial acotada y cacheada — ver abajo). Devuelve `{ "ready": true|false,
  "components": { "sqlite": {...}, "qdrant": {...} } }`, `200` cuando está listo y
  `503` cuando alguna de las dos está no saludable. A diferencia de `/health/live`, se
  registra *después* del limitador de tasa, y la sonda de Qdrant en sí está cacheada,
  de modo que una ráfaga de sondeos de readiness sin autenticar no se convierte en una
  ráfaga de solicitudes nuevas a Qdrant.
- **`GET /health`** — la instantánea diagnóstica completa (embedding, retención,
  planificadores, circuit breakers, conteos por nivel, etc.), que ahora requiere la
  misma autenticación Bearer que cualquier otra ruta. Comparte la misma sonda cacheada
  de Qdrant que `/health/ready`.

Devuelve un `HealthSnapshot` desde `GET /health`:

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
  }
}
```

`components.retention` también pasa a `"degraded"` (con un mensaje) cuando la última ejecución de GC — programada o manual — reportó un fallo parcial (falló un paso de archivado o eliminación), independientemente de la presión de capacidad por nivel. Vuelve a `"healthy"` en la siguiente ejecución de GC limpia.

`components.capacity` evalúa `retention.max_db_size_gb`/`retention.max_memories` (los límites duros) Y `retention.warn_at_percent` (un umbral de aviso temprano, 80 % por defecto) contra el tamaño en bytes y el conteo de memorias actuales del almacén — pasa a `"degraded"` en cuanto cualquiera de los dos cruza el porcentaje de aviso, con un mensaje que distingue "acercándose" al límite de haberlo "alcanzado" realmente, para que un operador tenga aviso previo antes de que las escrituras se vean afectadas. `db_size_percent`/`memory_count_percent` se reportan siempre, esté o no degradado.

`components.vector_reconciliation.state` es uno de `"reconciled"` (saludable — SQLite y el almacén vectorial coinciden), `"reconciling"` (una restauración o un re-embedding acotado en segundo plano está en curso), `"pending"` (los metadatos de SQLite necesitan vectores y nada los está reconciliando en este momento — el reintento automático se agotó, o hace falta ejecutar una reparación) o `"surplus_suspected"` (el almacén vectorial reporta materialmente más puntos gestionados de los que SQLite tiene memorias autoritativas — probablemente puntos huérfanos o solo-vector de una eliminación interrumpida). `drift_cause`, cuando no es `null`, distingue *por qué* `"reconciling"`/`"pending"` está degradado: `"full-rebuild"` (el modelo/dimensiones de embedding cambiaron desde la última restauración), `"inspection-failed"` (un fallo transitorio de lectura de Qdrant durante la última restauración, tratado de forma conservadora como necesitado de re-embedding — **no** un cambio de modelo), o `"partial-drift"` (un desajuste de checksum de contenido ordinario). Se conserva más allá de la llamada de restauración que lo detectó, por lo que sigue visible en sondeos posteriores de `/health` hasta que la reconciliación lo resuelva. `qdrant_points_total`/`sqlite_memory_count`/`checked_at` reportan la comparación bidireccional de conteos en caché (tarea 3.2) que detecta `"surplus_suspected"` — cacheada durante 60 segundos (un escaneo de todas las colecciones de Qdrant, no una lectura local barata), por lo que puede ir hasta ese tiempo por detrás de una escritura en vivo; ante un fallo transitorio al calcularla, los campos simplemente se omiten en ese sondeo en lugar de fallar toda la respuesta.

`components.sqlite` permanece en `"healthy"` pero incluye un `message` cuando la compilación de SQLite en uso no tiene el módulo `fts5`: la búsqueda de texto completo se ejecuta con el comparador heredado basado en `LIKE` (ver [Búsqueda de texto completo](#búsqueda-de-texto-completo)) en lugar de un índice FTS5/BM25. Esto también se registra una vez al iniciar (`event: "fts5_unavailable"`).

`components.bootstrap_hydration` pasa a `"degraded"` (nombrando la(s) colección(es) afectada(s) en `message`) mientras alguna colección de Qdrant esté registrada de forma duradera como `"failed"` en el estado de hidratación de bootstrap de este dispositivo — es decir, una pasada de hidratación de vectores a SQLite encontró un error (un fallo transitorio de red/Qdrant, no un problema de datos por punto) para esa colección y aún no se ha reintentado con éxito. Vuelve a `"healthy"` en cuanto una pasada de hidratación posterior (el siguiente inicio del proceso, o `bhgbrain repair --from-qdrant`) hidrata esa colección con éxito. Ver [Reparación y Recuperación](#reparación-y-recuperación).

**Lógica del estado general:**
- `unhealthy` — si SQLite o Qdrant no están en buen estado
- `degraded` — si el embedding está degradado/no disponible, O si la retención está degradada (sobre capacidad o vectores no sincronizados), O si la capacidad cruza su umbral de aviso, O si la reconciliación vectorial está en `reconciling`/`pending`/`surplus_suspected`, O si un planificador falló o no está activado, O si una colección de hidratación de bootstrap está degradada (fallida y a la espera de reintento)
- `healthy` — todos los componentes están en buen estado

**Estados de componentes:**

| Componente | Condición saludable | Condición degradada | Condición no saludable |
|---|---|---|---|
| `sqlite` | `SELECT 1` tiene éxito | — | La consulta lanza excepción |
| `qdrant` | Una consulta vectorial acotada y de solo lectura tiene éxito (un resultado vacío o una colección que aún no existe también cuentan como saludable) | — | La consulta vectorial en sí falla, incluso con el servidor accesible |
| `embedding` | La llamada a la API de embed tiene éxito | Credenciales faltantes o no accesible | — |
| `retention` | Todos los presupuestos dentro de los límites, sin vectores no sincronizados | Presupuesto excedido O vectores no sincronizados > 0 | — |
| `capacity` | Tamaño de BD y conteo de memorias ambos por debajo de `warn_at_percent` de sus límites configurados | Alguno cruza `warn_at_percent`, o alcanza su límite duro | — |
| `vector_reconciliation` | SQLite y Qdrant coinciden (sin metadatos no sincronizados, sin excedente sospechado) | Reconciliando, pendiente, o un excedente vectorial sospechado | — |
| `schedulers` | Cada trabajo programado configurado (limpieza, destilación) y la actualización de los payloads vectoriales está activado y sin fallo registrado | Un trabajo configurado falló en su última ejecución o no está activado | — |
| `bootstrap_hydration` | Cada colección de Qdrant descubierta está hidratada (o ninguna existe aún) | Al menos una colección falló al hidratarse y espera reintento | — |

**Códigos de estado HTTP (`GET /health`):**
- `200` tanto para `healthy` como para `degraded`
- `503` para `unhealthy`

(`GET /health/ready` usa su propio mapeo `ready`/`503` — ver arriba — independiente
del campo de estado `healthy`/`degraded`/`unhealthy` de `GET /health`.)

El estado de salud del embedding se almacena en caché durante 30 segundos para evitar
llamadas a la API de OpenAI por sonda. La sonda de salud de Qdrant (compartida por
`/health` y `/health/ready`) se cachea durante 5 segundos por la misma razón, y usa su
propio timeout corto e independiente del lado del cliente
(`qdrant.health_timeout_ms`, por defecto 3000) en lugar del más largo
`qdrant.operation_timeout_ms` usado por las llamadas a Qdrant en la ruta de solicitud
— un Qdrant estancado degrada la salud rápidamente sin que los llamantes tengan que
esperar el plazo operativo completo. Ver
[Referencia Completa de Configuración](#referencia-completa-de-configuración).

### Timeouts de Dependencias, Fan-Out Acotado y Cobertura del Circuit Breaker

Cada operación de Qdrant que emite el servidor — escrituras, lecturas,
limpieza/compactación, creación de snapshots, scroll/listado/eliminación de
colecciones — está acotada por `qdrant.operation_timeout_ms` (por defecto 10000,
basado en `AbortController` del lado del cliente) y se enruta a través del circuit
breaker compartido de Qdrant (`resilience.circuit_breaker`), de modo que un endpoint
de Qdrant bloqueado falla rápido en todas las rutas de código, no solo en algunas. La
sonda de salud usa deliberadamente su propio cliente y timeout separados
(`qdrant.health_timeout_ms`) y nunca toca el circuit breaker (ver arriba).

Una llamada a `recall`/`search` sin `collection` específica se abre en abanico sobre
todas las colecciones del namespace. Ese fan-out está acotado por `qdrant.fanout`:
`max_collections` (por defecto 25) limita a cuántas colecciones apunta como máximo una
llamada — más allá de eso la lista de objetivos se trunca de forma determinista — y
`concurrency` (por defecto 5) limita cuántas de ellas se ejecutan a la vez (en lotes de
tamaño fijo), y `per_target_limit` (por defecto 50) acota el `limit` propio de cada
objetivo mientras se abre realmente en abanico (más de un objetivo) — una búsqueda con
`collection` explícita siempre usa el `limit` completo y sin acotar del llamante. El
truncamiento se expone mediante el gauge `bhgbrain_qdrant_fanout_width`
y el contador `bhgbrain_qdrant_fanout_truncated_total` (ver [Métricas](#métricas)) y una
línea de log `qdrant_fanout_truncated`, no en el cuerpo de la respuesta de
`search`/`recall` en sí.

### Outbound AI Request Policy

Cada función compatible con OpenAI — embeddings (proveedor OpenAI; Azure conserva su
propio endpoint derivado por recurso), extracción multi-candidato, reranking opcional,
resumen con LLM, la fase de paráfrasis/HyDE con LLM de la expansión de consultas
múltiples, detección de contradicciones y distillation programada — envía sus
solicitudes de chat/embedding a través de una única frontera de solicitudes compartida,
en lugar de que cada función construya su propia llamada `fetch` de forma independiente.
Esa frontera proporciona:

- **Una URL base compartida** (`llm.base_url`, por defecto `https://api.openai.com/v1`):
  apúntala a una puerta de enlace compatible con OpenAI validada para enrutar todas esas
  funciones a la vez a través de ella. Los nombres de modelo, credenciales y timeouts
  específicos de cada función (`pipeline.extraction_timeout_ms`,
  `search.rerank.timeout_ms`, etc.) no se ven afectados — solo el endpoint y el esquema
  de reintentos se comparten.
- **Autenticación Entra compartida opcional** (`llm.auth`, por defecto `"api-key"`):
  con `"entra"`, cada función de chat se autentica contra `llm.base_url` con un
  token de Microsoft Entra de la identidad administrada (resuelto en cada
  intento, renovado antes de expirar) en lugar de su clave API específica —
  ver [Azure Entra ID (identidad administrada)](#azure-entra-id-identidad-administrada).
- **Un plazo que cubre toda la respuesta**, no solo la conexión inicial: el timeout
  configurado permanece activo durante la recepción de cabeceras, la lectura del cuerpo,
  el parseo JSON y la propia validación de respuesta de la función. Un proveedor que
  devuelve cabeceras exitosas y luego se detiene a mitad del cuerpo sigue abortando al
  llegar al plazo y — cuando la función está protegida por un circuit breaker — se
  registra como un fallo del breaker, no como un éxito silencioso.
- **Clasificación uniforme de fallos HTTP/de red**: `429` y `408` siempre son
  reintentables; `500`/`502`/`503`/`504` son reintentables (otros códigos 5xx y
  cualquier otro 4xx se tratan como permanentes — reintentar no puede arreglar
  credenciales incorrectas o una carga malformada); los errores de red y los timeouts
  son reintentables. Una cabecera `Retry-After` en una respuesta `429`/`5xx` eleva el
  retraso del siguiente intento a al menos ese valor, acotado por
  `llm.retry.max_backoff_ms`.
- **Reintentos acotados y con jitter** (`llm.retry.max_attempts`/`backoff_ms`/
  `max_backoff_ms`, por defecto `3`/`200`/`2000`): todo el bucle de reintentos de una
  llamada lógica — incluyendo cada intento interno — registra como máximo un resultado
  de circuit breaker, de modo que un fallo transitorio que tiene éxito en el segundo
  intento nunca dispara un breaker que un proveedor sano no dispararía. Las solicitudes
  de embeddings usan su propio esquema equivalente `embedding.retry` (incluyendo
  `max_backoff_ms`) en lugar de `llm.retry`, ya que los embeddings ya tienen su propia
  preocupación de agrupación por lotes (`max_batch_inputs`).
- **Validación de la respuesta antes de confiar en cualquier salida del proveedor**:
  cada solicitud de embedding (tanto OpenAI como Azure, fragmentada según
  `embedding.max_batch_inputs`) verifica que el array devuelto tenga exactamente un
  vector por entrada solicitada y que cada vector coincida con las
  `embedding.dimensions` configuradas antes de reensamblar los resultados en el orden
  de entrada — un lote corto o malformado hace fallar toda la llamada en lugar de
  asociar vectores silenciosamente con las memorias equivocadas.

La búsqueda semántica preserva el error clasificado original del proveedor de
embeddings (su código y si es reintentable) en lugar de reemplazarlo siempre por un
mensaje genérico; la ruta de degradación a solo-texto-completo de la búsqueda híbrida
registra y mide esa misma clasificación junto con el fallback `fulltext_only`, de modo
que un operador puede distinguir un límite de tasa transitorio de un fallo de
autenticación permanente en cualquiera de los dos modos.

### MCP sobre HTTP es sin estado

El transporte HTTP sirve MCP sin sesiones de protocolo (cambio incompatible en esta
versión). Cada solicitud `POST /mcp` — `initialize`, `tools/call`, cualquiera — recibe
un servidor MCP nuevo en memoria y un transporte SDK sin estado, y se responde por sí
misma. El servidor no expide ninguna `Mcp-Session-Id`, no exige ninguna e ignora la que
un cliente envíe, de modo que una llamada a herramienta tiene éxito sin un `initialize`
previo, tras cualquier período de inactividad y a través de un reinicio del servidor.
Cuando una solicitud termina — o su cliente corta la conexión a mitad de la solicitud —
todo lo creado para ella se cierra y se libera.

`GET /mcp` y `DELETE /mcp` responden `405` con `Allow: POST` (también un cambio
incompatible): el transporte sin estado no mantiene abierto ningún flujo de eventos
independiente, y no hay ninguna sesión que terminar. La autenticación, la limitación de
tasa y el límite de tamaño de solicitud se siguen aplicando antes que nada de esto,
exactamente como en cualquier otra ruta.

En el plano operativo, el registro de sesiones, el barrido de inactividad, el tope de
capacidad y el conteo de flujos se han eliminado, junto con sus métricas
(`bhgbrain_mcp_sessions_active`, `bhgbrain_mcp_sessions_evicted_total`) y eventos de
registro (`mcp_session_*`, `mcp_stream_*`) — quien los observaba debe pasar a
`tool_call`/`tool_error` (por llamada, con `request_id`) y `/health/live`. Los antiguos
ajustes `transport.http.mcp_session` ya no existen; un `config.json` que aún contenga el
bloque carga (se ignora), y el servidor registra exactamente un evento
`config_deprecated` al arrancar si algún valor difería de su antiguo valor por defecto.

**MCP SDK v2 y revisión `2026-07-28`:** ambos transportes se ejecutan ahora sobre
`@modelcontextprotocol/server` y `@modelcontextprotocol/node` (reemplazando
`@modelcontextprotocol/sdk`). En HTTP, `createMcpHandler` atiende las solicitudes
`2026-07-28` sin handshake: `server/discover` anuncia `2026-07-28`, las capacidades y
las instrucciones del servidor, y cada solicitud lleva su propia versión de protocolo y
capacidades de cliente. El SDK valida `MCP-Protocol-Version`, `Mcp-Method` y `Mcp-Name`
contra el cuerpo de la solicitud y responde `400` ante cualquier discrepancia o versión
no compatible. Las solicitudes POST de la era `2025` sin sobre moderno se enrutan mediante
`isLegacyRequest` a un transporte sin estado por solicitud con `enableJsonResponse: true`,
de modo que los clientes antiguos reciben exactamente las mismas respuestas JSON que antes.
En stdio, `serveStdio` fija una instancia por conexión para la era que abre la conexión
(`server/discover` o sobre moderno frente a `initialize`). `tools/list`, `prompts/list`,
`resources/list`, `resources/templates/list` y `server/discover` llevan
`cacheScope: "public"`, `ttlMs: 300000` en respuestas `2026-07-28`; los resultados que
contienen contenido de memoria permanecen en `cacheScope: "private"`, `ttlMs: 0`. Cada
solicitud MCP registra `mcp_request` (`method`, `era`, `protocol_version`) e incrementa
`bhgbrain_mcp_requests_total{era}` para que los operadores puedan ver cuándo los clientes
de la era `2025` han migrado.

**Cancelación y progreso:** cuando un cliente se desconecta (socket HTTP cerrado o pipe
de stdio terminado) o envía `notifications/cancelled`, las llamadas en curso a `import`,
`repair` (`from-qdrant`, `re-embed` y `reconcile`), `consolidate list` y `backup create` se
detienen en su siguiente punto seguro — entre lotes o páginas, nunca a mitad de una
escritura en ambos almacenes. El trabajo ya confirmado permanece legible y consultable, y
un `repair` posterior completa una ejecución de `re-embed`, `reconcile` o `from-qdrant` detenida.
`backup restore` no se interrumpe una vez iniciada la activación. Una llamada detenida
registra `tool_cancelled` con `tool`, `duration_ms` y `units_completed`, y registra
`status="cancelled"` en `bhgbrain_tool_calls_total`. `POST /tool/:name` vincula la misma
señal de cancelación al evento `close` de la respuesta HTTP; la CLI no pasa ninguna señal.
Cuando una solicitud `tools/call` lleva `_meta.progressToken`, `import` y `repair` emiten
`notifications/progress` tras cada lote o página (con `total` para `import` y `re-embed`;
sin `total` para `from-qdrant`, cuyo total no se conoce de antemano). Sin token no hay
notificaciones.

### Métricas

```bash
GET /metrics
```

Cuando `observability.metrics_enabled: true` (por defecto `false`), esto devuelve métricas en formato
de exposición de texto de Prometheus: una línea `# TYPE <name> <counter|gauge|histogram>` una vez por
nombre de métrica, seguida de líneas `name{label="value",...} value` (el segmento `{...}` se omite en
las métricas sin etiquetas).

Cuando las métricas están deshabilitadas, la ruta sigue existiendo — responde `503` con una explicación
explícita (`{"metrics_enabled": false, "message": "..."}`) en lugar del `404` genérico de "ruta no
encontrada" de Express, y el servidor registra un evento `metrics_disabled` al iniciar, de modo que "¿está
`/metrics` deshabilitado, o esta compilación simplemente no lo tiene" nunca es ambiguo, ni al sondear ni
en el registro.

| Métrica | Tipo | Descripción |
|---|---|---|
| `bhgbrain_tool_calls_total` | contador | Conteo monótono de finalizaciones de herramientas, etiquetado con `tool` (del conjunto fijo de despacho — un nombre no reconocido se reporta como `invalid_tool`, sin asignar nunca su propia serie) y `status` (`ok`/`error`/`cancelled`). A diferencia del histograma de latencia de abajo, este nunca reinicia su ventana, por lo que `error / total` calculado solo con este contador sigue siendo significativo indefinidamente, no solo en las últimas 1.000 llamadas. |
| `bhgbrain_mcp_requests_total` | contador | Conteo monótono de solicitudes MCP atendidas en `/mcp` y stdio, etiquetado con `era` (`modern` para solicitudes `2026-07-28`, `legacy` para solicitudes de la era `2025`). |
| `bhgbrain_tool_handler_ms_avg` | histograma | Latencia promedio del manejador de herramientas en milisegundos, etiquetada con `tool` y `status`. Se registra en cada llamada, incluidos los fallos. |
| `bhgbrain_tool_handler_ms_p50` | histograma | Percentil 50 de la latencia del manejador de herramientas, etiquetada con `tool` y `status` |
| `bhgbrain_tool_handler_ms_p95` | histograma | Percentil 95 de la latencia del manejador de herramientas, etiquetada con `tool` y `status` |
| `bhgbrain_tool_handler_ms_p99` | histograma | Percentil 99 de la latencia del manejador de herramientas, etiquetada con `tool` y `status` |
| `bhgbrain_tool_handler_ms_sample_count` | medidor | Ocupación actual de la ventana móvil (0-1000) para este par `tool`/`status` — **no** es monótono, ya que las muestras antiguas salen de la ventana |
| `bhgbrain_tool_handler_ms_observations_total` | contador | Total monótono real de cada muestra de latencia del manejador de herramientas jamás registrada para este par `tool`/`status`, sin verse afectado por el desalojo de la ventana móvil |
| `embedding_embed_batch_ms_p95` | histograma | Percentil 95 de la latencia del lote de embeddings |
| `search_total_ms_p95` | histograma | Percentil 95 de la latencia de búsqueda de extremo a extremo |
| `search_result_count_avg` | histograma | Número promedio de resultados devueltos por llamada a `search`/`recall`, etiquetado con `mode` (`semantic`/`fulltext`/`hybrid`). Cuenta solo los resultados específicos del modo - las coincidencias archivadas añadidas por `include_archived` quedan excluidas. |
| `search_result_count_p50` | histograma | Percentil 50 del número de resultados, etiquetado con `mode` |
| `search_result_count_p95` | histograma | Percentil 95 del número de resultados, etiquetado con `mode` |
| `search_result_count_p99` | histograma | Percentil 99 del número de resultados, etiquetado con `mode` |
| `search_result_count_sample_count` | medidor | Ocupación actual de la ventana móvil, etiquetado con `mode` |
| `search_result_count_observations_total` | contador | Total monótono real de muestras de `search_result_count`, etiquetado con `mode` |
| `search_result_score_avg` | histograma | Puntuación compuesta promedio de los resultados por llamada a `search`/`recall`, etiquetado con `mode`. Una muestra por resultado; excluye las coincidencias archivadas, que llevan una puntuación de marcador de posición (no de relevancia). |
| `search_result_score_p50` | histograma | Percentil 50 de la puntuación compuesta de los resultados, etiquetado con `mode` |
| `search_result_score_p95` | histograma | Percentil 95 de la puntuación compuesta de los resultados, etiquetado con `mode` |
| `search_result_score_p99` | histograma | Percentil 99 de la puntuación compuesta de los resultados, etiquetado con `mode` |
| `search_result_score_sample_count` | medidor | Ocupación actual de la ventana móvil, etiquetado con `mode` |
| `search_result_score_observations_total` | contador | Total monótono real de muestras de `search_result_score`, etiquetado con `mode` |
| `bhgbrain_memory_count` | medidor | Recuento total de memorias actual (actualizado en escritura/eliminación) |
| `bhgbrain_rate_limit_buckets` | medidor | Cubos de seguimiento de límite de tasa activos |
| `bhgbrain_rate_limited_total` | contador | Total de solicitudes con límite de tasa excedido |
| `bhgbrain_rate_limit_capacity_rejected_total` | contador | Total de solicitudes rechazadas con 429 porque el mapa de cubos de límite de tasa estaba al límite `security.rate_limit_max_buckets` para una identidad de cliente genuinamente nueva |
| `bhgbrain_http_origin_rejected_total` | contador | Total de solicitudes HTTP rechazadas con 403 `FORBIDDEN` por la verificación de Origin/Host, etiquetadas con `reason` (`origin` o `host`) |
| `bhgbrain_qdrant_fanout_width` | medidor | Número de colecciones a las que se abrió en abanico la consulta `search`/`recall` sin colección más reciente, tras cualquier truncamiento por `qdrant.fanout.max_collections` |
| `bhgbrain_qdrant_fanout_truncated_total` | contador | Se incrementa cada vez que se trunca la lista de colecciones objetivo de una consulta sin colección a `qdrant.fanout.max_collections` |
| `recall_zero_after_filter` | contador | Se incrementa cuando la revalidación defensiva de tipo/etiquetas/`after`/`before` posterior a la recuperación de `recall` elimina un resultado que el almacén ya había declarado coincidente — una señal de inanición de filtros que debería permanecer en 0 en estado estable |
| `search_zero_after_filter` | contador | Se incrementa cuando la revalidación defensiva `after`/`before` posterior a la recuperación de `search` elimina un resultado que el almacén ya había declarado coincidente — una señal de inanición de filtros que debería permanecer en 0 en estado estable |
| `search_embedding_degraded` | contador | Se incrementa cuando una búsqueda recae fuera de la puntuación semántica porque el proveedor de embeddings o el almacén de vectores no está disponible, etiquetado con `mode` (`semantic`/`hybrid`). **No** etiquetado con `namespace` — un valor no acotado y controlado por el llamador nunca se convierte en una etiqueta de métrica (ver abajo). |
| `bhgbrain_metrics_dropped_series_total` | contador | Conteo acumulado de nuevas series de métricas que el registro rechazó porque ya estaba en su límite fijo. Presente (en `0`) desde el primer sondeo, para que la saturación sea visible sin asignar ella misma una serie. |
| `bhgbrain_metrics_registry_size` | medidor | Número total actual de series distintas (contadores + familias de histogramas) que mantiene el registro en proceso |

Por ejemplo:

```
# TYPE bhgbrain_tool_handler_ms_p95 histogram
bhgbrain_tool_handler_ms_p95{tool="recall",status="ok"} 12
bhgbrain_tool_handler_ms_p95{tool="remember",status="error"} 340
```

Los histogramas usan un búfer circular acotado de las últimas 1.000 muestras **por combinación de
etiquetas** (cada par herramienta/estado tiene su propia ventana de 1.000 muestras) — la ocupación de
esa ventana móvil se expone como un medidor `_sample_count`, nunca como un contador `_count`, para que
un scraper no pueda confundirlo con un valor monótono; el contador `_observations_total` junto a él es
la cifra monótona real. Las métricas son solo en proceso — no hay push externo. Dado que los fallos
ahora se incluyen en `bhgbrain_tool_handler_ms`, sus p95/p99 reflejan la cola lenta de fallos (tiempos
de espera agotados, aperturas de disyuntor de circuito, etc.) y pueden mostrar valores más altos que
antes de que esta métrica registrara fallos.

**Cardinalidad acotada:** todo el registro en proceso (cada contador y familia de histogramas
combinados) está limitado a un número total fijo de series. Los valores de etiqueta que de otro modo
serían ilimitados — un nombre de herramienta no reconocido de un llamador REST que sondea rutas
arbitrarias `/tool/:name`, un namespace, una colección — se normalizan a un pequeño vocabulario fijo
antes de usarse como etiqueta (`invalid_tool` para un nombre de herramienta no reconocido) o se omiten
por completo del conjunto de etiquetas (namespace/colección), de modo que ninguna combinación de
entradas controladas por el llamador puede hacer crecer el registro sin límite. Una vez alcanzado el
límite, una serie genuinamente nueva se rechaza en lugar de asignarse (visible mediante
`bhgbrain_metrics_dropped_series_total`/`bhgbrain_metrics_registry_size` arriba); una serie ya existente
nunca se ve afectada.

### Correlación de Solicitudes y Registros Estructurados

Cada respuesta HTTP lleva una cabecera `X-Request-Id` — reutilizada de una cabecera `X-Request-Id`
entrante si está presente (para que una solicitud siga siendo rastreable a través de un proxy
delantero), o generada de nuevo en caso contrario — y cada línea de registro que el servidor produce
mientras atiende esa solicitud (la llamada a la herramienta en sí, y el manejador de errores terminal
en caso de fallo) incluye el mismo campo `request_id`, más `client_id` cuando es derivable. Sobre MCP,
cada llamada a herramienta además lleva un `call_id`. Esto es
lo que permite a un operador extraer cada línea de registro de una solicitud fallida específica de un
servidor concurrente y ocupado — mediante grep sobre el `request_id` visible para el
cliente desde una cabecera o error, no sobre una ventana de tiempo en la que varias llamadas
concurrentes podrían encajar igualmente.

Cada línea de registro también lleva campos base fijos `service`/`version`, y cualquier excepción se
registra bajo un único campo `err` (tipo, mensaje, stack y — cuando el `Error` subyacente se construyó
con `{ cause }` — la cadena de causas incorporada en ese mismo mensaje/stack) en lugar de un conjunto de
campos `error`/`message`/`stack` aplanado e inconsistentemente nombrado por punto de llamada. El propio
`code`/`retryable` de un `BrainError` se traslada a ese mismo objeto `err`.

La CLI (`bhgbrain ...`) siempre escribe sus propios registros estructurados en **stderr**, reservando
**stdout** para el resultado JSON que un script que canaliza la salida del comando espera poder analizar
limpiamente (reflejando la división existente de stdout/stderr del transporte MCP stdio — ver
[modo stdio](#modo-stdio-mcp-sobre-stdinstdout)).

Una condición que es verdadera durante toda la vida de un proceso (p. ej. "no hay token bearer
configurado, por lo que este servidor sirve tráfico sin autenticar") se registra una vez por arranque
del servidor, no una vez por solicitud — un despliegue en loopback que atiende miles de solicitudes no
ahoga sus registros de nivel warn repitiendo la misma línea miles de veces.

---

## Seguridad

### Autenticación HTTP

Al ejecutarse en modo HTTP, las solicitudes a todos los endpoints excepto
`/health/live` y `/health/ready` requieren un token `Bearer` — la instantánea
diagnóstica completa `/health` está autenticada como cualquier otra ruta (ver
[Salud y Métricas](#salud-y-métricas)):

```
Authorization: Bearer <your-token>
```

El valor del token se lee desde la variable de entorno nombrada en `transport.http.bearer_token_env` (predeterminado: `BHGBRAIN_TOKEN`). Si la variable de entorno no está configurada, todas las solicitudes HTTP pasan (se registra una advertencia pero la autenticación no se aplica — para enlaces solo de loopback esto es aceptable).

El token proporcionado se compara con el secreto configurado usando una comparación de tiempo constante (`crypto.timingSafeEqual`), de modo que una discrepancia no filtra información temporal sobre qué byte difiere. Los tokens con una longitud distinta a la del secreto configurado fallan de forma cerrada inmediatamente, sin intentar la comparación de tiempo constante.

Una solicitud sin un token válido recibe `401` con un desafío Bearer según RFC 6750 en el encabezado `WWW-Authenticate`: `Bearer realm="bhgbrain"` cuando no se envió ningún token, y `Bearer realm="bhgbrain", error="invalid_token"` cuando se envió un token y fue rechazado. El desafío no lleva ningún parámetro `resource_metadata` — el servidor no es un servidor de recursos OAuth y no sirve metadatos de recursos protegidos. El cuerpo del error JSON no cambia.

**Fail-closed para enlaces externos:** Si el host HTTP es no-loopback (no `127.0.0.1`, `localhost` o `::1`) y no se ha configurado ningún token, el servidor **se niega a iniciar**:

```
SECURITY: HTTP binding to "0.0.0.0" is externally reachable but no bearer token is configured...
```

Para permitir explícitamente el acceso externo sin autenticación (no recomendado), establece:
```json
{ "security": { "allow_unauthenticated_http": true } }
```

Se registra una advertencia de alta visibilidad al inicio cuando esto está activo.

### Aplicación de Loopback

Por defecto, los enlaces HTTP no-loopback se rechazan incluso antes de la verificación de autenticación:

```json
{ "security": { "require_loopback_http": true } }
```

Para enlazarse a una dirección no-loopback (p.ej., para clientes remotos en una LAN):
```json
{
  "transport": { "http": { "host": "0.0.0.0" } },
  "security": { "require_loopback_http": false }
}
```

Asegúrate de que `BHGBRAIN_TOKEN` esté configurado en esta configuración.

### Exposición de Herramientas de Operador

`security.expose_admin_tools` (predeterminado `false`) controla si las acciones de
operador que reemplazan o reescriben datos almacenados se exponen a llamadores MCP
(HTTP y stdio) y REST:

- **Ocultas (`false`, predeterminado):** `repair` se omite de MCP `tools/list` (y
  llamarlo vía MCP devuelve el mismo error de protocolo `-32602` de herramienta
  desconocida que cualquier herramienta no reconocida; vía REST devuelve
  `INVALID_INPUT`). `backup` acepta solo `create` y `list`; `action: "restore"` se
  rechaza con `INVALID_INPUT` indicando la ruta de la CLI. `backup create` y
  `backup list` siguen siendo llamables para que una sesión pueda tomar una copia de
  seguridad antes de trabajo arriesgado. Ten en cuenta que cada `backup create`
  sigue ejecutando la poda de retención (`backup.retention.max_count`/`max_age_days`).
- **Habilitadas (`true`):** `repair` y todas las acciones de `backup` (`create`,
  `restore`, `list`) están disponibles para llamadores MCP y REST. Aun así,
  `backup restore` a través de MCP y REST está limitado a archivos regulares dentro de
  `<data_dir>/backups` (ver [Restauración desde una Copia de Seguridad](#restauración-desde-una-copia-de-seguridad));
  solo la CLI puede restaurar desde una ruta arbitraria.

La CLI (`bhgbrain backup restore <path>`, `bhgbrain repair --re-embed`,
`bhgbrain repair --reconcile`, `bhgbrain repair --from-qdrant`) y las llamadas directas a
`BackupService.create()`
(como un trabajo cron externo que ejecuta `bhgbrain backup create`) nunca se ven
afectadas por este ajuste. Para habilitar las herramientas de operador:

```json
{ "security": { "expose_admin_tools": true } }
```

> **Nota de reversión (rollback):** un `config.json` escrito por primera vez (o
> reescrito tras un cambio de ID de dispositivo) por una versión que incluye este
> ajuste contiene `security.expose_admin_tools`. Las versiones anteriores validan
> `config.json` con un esquema estricto y rechazarán esa clave desconocida — elimina
> `"expose_admin_tools"` de `security` antes de volver a una imagen anterior. Los
> archivos `config.json` existentes no se reescriben en un arranque normal.

### Verificación de Origin y Host

Todas las rutas HTTP verifican `Origin` y (según si hay un token Bearer configurado) `Host` antes de la autenticación o de que se ejecute cualquier handler, de modo que una página web no pueda usar DNS rebinding para leer, modificar o borrar memorias en un servidor que se ejecuta sin token:

- **`Origin` (siempre verificado, en todas las rutas):** una solicitud sin cabecera `Origin` (todos los clientes MCP de CLI y agentes) no se ve afectada. Cuando `Origin` está presente, debe ser un origen loopback (`http://localhost`, `http://127.0.0.1` o `http://[::1]`, en cualquier puerto) o coincidir exactamente con un valor de `security.allowed_origins` (valores completos `scheme://host[:port]`, predeterminado `[]`). Cualquier otro valor — incluidos `Origin: null`, un valor no parseable o un nombre parecido como `http://localhost.attacker.example` — se rechaza con HTTP `403` (`{ error: { code: "FORBIDDEN", retryable: false } }`). Esto aplica igualmente a `/mcp`, `/tool/:name`, `/resource`, `/metrics` y las sondas de salud.
- **`Host` sin token Bearer configurado:** en cualquier dirección de enlace (`127.0.0.1` o `0.0.0.0`), todas las rutas excepto `/health/live` y `/health/ready` exigen que `Host` sea `localhost`, `127.0.0.1` o `[::1]` (cualquier puerto) o esté listado en `security.allowed_hosts` (nombres de host sin puerto, predeterminado `[]`). Un `Host` ausente o inesperado se rechaza con `403`. Las sondas de salud están exentas de la verificación de `Host` para que los orquestadores puedan sondear por dirección IP, pero no de la verificación de `Origin`.
- **`Host` con token Bearer configurado:** `Host` no se verifica a menos que `security.allowed_hosts` no esté vacío; si lo rellenas, `Host` debe ser un nombre loopback o estar en esa lista.

Los rechazos se registran en nivel `warn` (`origin_rejected` o `host_rejected`, con el valor rechazado y la ruta) y se cuentan en `bhgbrain_http_origin_rejected_total{reason="origin"|"host"}`. No se añaden cabeceras `Access-Control-Allow-*` (CORS).

**Solución de problemas de `403 FORBIDDEN`:** revisa el log del servidor buscando `origin_rejected` o `host_rejected` para ver el valor rechazado. Añade un origen legítimo de navegador/herramienta (p. ej. `"https://tools.example"`) a `security.allowed_origins`, o un nombre de host no loopback por el que se acceda a un servidor abierto (p. ej. `"nas"` para `http://nas:3721`) a `security.allowed_hosts`, y reinicia.

### Confianza de Proxy

`security.trust_proxy` (predeterminado `false`) se pasa directamente a `app.set('trust proxy', ...)` de Express, lo que controla cómo se deriva `req.ip` y, por lo tanto, qué identidad usa el limitador de tasa. Acepta `false`, un número de saltos positivo, o un array de IPs/subredes de proxy confiables — **el booleano heredado `true` ("confiar en cada salto") ya no se acepta** y falla la validación de configuración con orientación de migración, porque permite que una entrada *más a la izquierda* de `X-Forwarded-For` suministrada por el llamador elija su propia identidad de cliente incluso a través de exactamente un salto de proxy inverso real:

- **Deshabilitado (predeterminado, `false`):** `req.ip` es el peer de socket directo. Esto es preciso para el despliegue solo-loopback documentado. Si de todos modos hay un proxy inverso delante, todos los clientes proxied colapsan en la única IP del proxy, y los encabezados `X-Forwarded-For` suministrados por el llamador se ignoran (por lo que no pueden falsificarse para dividir o evadir límites de tasa).
- **Número de saltos (un entero positivo):** confía en exactamente esa cantidad de saltos de proxy inverso más cercanos al servidor. Con `1` detrás de un proxy inverso confiable, `req.ip` se resuelve a la entrada más a la derecha (más cercana al servidor) de `X-Forwarded-For` — la que realmente estableció tu proxy —, no a un prefijo izquierdo arbitrario suministrado por el llamador.
- **Lista de subredes/direcciones (un array de strings):** confía solo en los saltos cuya dirección coincida con una de las IPs o subredes CIDR dadas (p. ej. `["10.0.0.0/8"]`), el formato estándar de Express/`proxy-addr`.

```json
{ "security": { "trust_proxy": 1 } }
```

```json
{ "security": { "trust_proxy": ["10.0.0.0/8"] } }
```

Migrando desde un `"trust_proxy": true` preexistente: reemplázalo por el número de saltos de tu cadena real de proxies inversos (normalmente `1` para un único balanceador de carga o ingress delante del servidor) o la(s) subred(es) confiable(s) en la que se ejecuta.

### Límite de Tasa

Las solicitudes HTTP tienen límite de tasa por dirección IP de cliente:

- Predeterminado: 100 solicitudes por minuto (`security.rate_limit_rpm`)
- El estado del límite de tasa se basa en la IP confiable, derivada según `security.trust_proxy` arriba (no en el encabezado `x-client-id`)
- Los clientes que exceden el límite reciben HTTP 429 con `{ error: { code: "RATE_LIMITED", retryable: true } }`
- Las solicitudes sin IP de cliente derivable fallan de forma cerrada con HTTP 400 (`INVALID_INPUT`) en lugar de compartir un único cubo de reserva
- Los encabezados de respuesta incluyen `X-RateLimit-Limit` y `X-RateLimit-Remaining`
- El mapa de cubos tiene una capacidad máxima estricta, `security.rate_limit_max_buckets` (predeterminado 10.000). Los cubos expirados se barren de forma independiente cada 30 segundos mediante un temporizador `unref` (no ligado oportunistamente a la llegada de solicitudes, por lo que la limpieza ocurre incluso cuando el tráfico se detiene por completo). Al llegar a la capacidad, se ejecuta un último barrido antes de rechazar con HTTP 429 (`{ error: { code: "RATE_LIMITED", retryable: true } }`) a una identidad de cliente genuinamente nueva, en lugar de seguir haciendo crecer el mapa — un cliente ya registrado nunca se ve afectado por esto.
- El estado del límite de tasa está delimitado por instancia de servidor/middleware, de modo que instancias independientes (p. ej. en pruebas) nunca comparten cubos

### Límite de Tamaño de Solicitud

Los cuerpos de solicitudes HTTP están limitados a `security.max_request_size_bytes` (predeterminado 1 MB = 1.048.576 bytes). Las solicitudes demasiado grandes reciben HTTP 413.

### Redacción de Logs

Cuando `security.log_redaction: true` (predeterminado), los bearer tokens que aparecen en la salida de logs se redactan. Los logs de fallo de autenticación muestran solo una vista previa truncada de los tokens inválidos. Los campos de contenido de memoria (`content`, `preview`, `summary` y cualquier `*.content` anidado) se redactan de la misma forma en la salida de logs estructurados, aplicado mediante las rutas de redacción configuradas del logger, no por omisión en cada punto de registro.

### Detección de Secretos en el Contenido

El pipeline de escritura escanea todo el contenido de memoria entrante en busca de credenciales y secretos antes del almacenamiento. Cualquier contenido que coincida con patrones de credenciales se rechaza con `INVALID_INPUT`. Esto se aplica a todas las herramientas y transportes.

---

## Recursos MCP

BHGBrain expone recursos MCP (legibles vía `ReadResource`) además de las herramientas.

### Recursos Estáticos

| URI | Nombre | Descripción |
|---|---|---|
| `memory://list` | Lista de Memorias | Lista paginada con cursor de memorias (más recientes primero) |
| `memory://inject` | Inject de Sesión | Bloque de contexto con presupuesto para auto-inject (categorías + memorias principales) |
| `category://list` | Categorías | Todas las categorías con vistas previas |
| `collection://list` | Colecciones | Todas las colecciones con recuentos de memorias |
| `health://status` | Estado de Salud | Instantánea completa de salud |

### Plantillas de Recursos (Parametrizadas)

| Plantilla URI | Nombre | Descripción |
|---|---|---|
| `memory://{id}` | Detalles de Memoria | Registro completo de memoria por UUID |
| `memory://{id}/revisions` | Revisiones de Memoria | Historial de revisiones de una memoria, más reciente primero |
| `memory://inject/{hint}` | Inject de Sesión (con pista) | Bloque de contexto con presupuesto cuya sección de memorias se selecciona por relevancia híbrida a la pista, en lugar de recencia |
| `category://{name}` | Categoría | Contenido completo de categoría por nombre |
| `collection://{name}` | Colección | Memorias en una colección específica |

### Notificaciones de Cambio de Lista de Recursos (list_changed)

A través del transporte stdio, BHGBrain declara la capacidad MCP `resources.listChanged`. Después de que una
llamada a `collections` con `action: "create"` o `"delete"`, o una llamada a
`category` con `action: "set"` o `"delete"`, tenga éxito, el servidor envía una
notificación `notifications/resources/list_changed` para que un cliente conectado
sepa que `collection://list` / `category://list` cambió, en lugar de confiar en una
copia en caché obsoleta. Las acciones de lectura (`list`, `get`) y las mutaciones
fallidas nunca disparan una notificación; las escrituras de memoria simples
(`remember`, `forget`, etc.) tampoco — `memory://list` cambia con demasiada
frecuencia por llamada para que la notificación sea útil ahí. La capacidad se declara
solo donde se entrega: el transporte Streamable HTTP `/mcp` sin estado no declara
`resources.listChanged` (y nunca envía la notificación, ya que sus solicitudes no
mantienen ninguna conexión abierta), por lo que un cliente HTTP ve una capacidad `resources` vacía en el
resultado de `initialize` del servidor.

`category://list` y `collection://list` (así como la propia página `memories` de
`collection://{name}`, documentada más abajo bajo `memory://list`) también se
ensamblan dentro de `defaults.max_response_chars`, cada uno reportando
`truncated: true` si un gran número de filas tuvo que omitirse para mantenerse
dentro del presupuesto — el mismo patrón que usan los `results` de `recall`,
aplicado de forma consistente en todo recurso con forma de lista.

### `memory://list` — Listado Paginado de Memorias

Parámetros de consulta:
- `namespace` — namespace a listar (predeterminado: `global`)
- `limit` — tamaño de página, 1–100 (predeterminado: 20)
- `cursor` — cursor opaco de la respuesta anterior para paginación

Respuesta:
```json
{
  "items": [/* objetos MemoryRecord */],
  "cursor": "2026-03-15T12:00:00.000Z|<uuid>",
  "total_results": 1234,
  "truncated": true
}
```

La paginación usa cursores compuestos (`created_at|id`) para un orden estable. Los empates en la misma marca de tiempo se desempatan por ID, asegurando que ninguna fila se omita o duplique entre páginas.

La página (ya acotada por `limit`) se ensambla además dentro de
`defaults.max_response_chars`, de la misma forma que los `results` de `recall` —
`items` grandes (campos `content` largos) pueden hacer que `items.length` sea menor
que `limit` incluso en la última página. `truncated` es `true` siempre que aplique
cualquiera de las dos causas (existen más páginas, o esta página tuvo que omitir
elementos finales), y `cursor` siempre reanuda desde el último elemento realmente
incluido en `items`, de modo que un corte por presupuesto de bytes nunca hace que la
siguiente página omita una memoria silenciosamente.

`memory://list` y `memory://{id}` aplican la misma regla de visibilidad de ciclo de vida que `search`/`recall`: una memoria `T2`/`T3` expirada y elegible para decaimiento se excluye (las lecturas en `memory://{id}` devuelven `NOT_FOUND`). Las memorias `T0` y `T1` permanecen visibles sin importar la expiración transitoria.

### `memory://inject` — Inyección de Contexto de Sesión

El recurso inject construye un payload de texto con presupuesto para inyectar en una ventana de contexto LLM:

1. El contenido de categorías se antepone primero (contenido completo, en orden),
   limitado a su parte reservada del presupuesto:
   `(1 - auto_inject.memory_budget_fraction) × presupuesto`. Lo que las categorías
   dejen sin usar pasa a la sección de memorias siguiente (sin desperdicio).
2. **Las memorias fijadas (pinned) se incluyen siempre a continuación**, antes de
   la selección por recencia/relevancia, sin importar en qué posición quedarían de
   otro modo (ver [Fijar Memorias para Inyección Garantizada](#fijar-memorias-para-inyección-garantizada)
   más abajo).
3. Las memorias se añaden dentro del presupuesto restante (contenido o resumen
   según el espacio) — siempre al menos `auto_inject.memory_budget_fraction ×
   presupuesto` cuando existen memorias, de modo que el contenido de categorías ya
   no puede dejar sin espacio a la sección de memorias.
   - `memory://inject` (sin pista): memorias principales por **recencia**, sin
     cambios respecto a antes de esta opción.
   - `memory://inject/{hint}`: memorias principales por **relevancia híbrida** a la
     pista (ver más abajo).
   - Una memoria que está fijada y además sería seleccionada aquí se excluye de
     este paso (por ID), de modo que aparece exactamente una vez y no consume un
     puesto adicional de `auto_inject_limit`.
4. El payload se trunca en `auto_inject.max_chars`, interpretado según
   `auto_inject.budget_unit` (predeterminado 30.000 caracteres). Esto también se
   aplica al contenido fijado: si las memorias fijadas de un namespace por sí solas
   superan la parte reservada de la sección de memorias, se truncan por elemento
   como cualquier otro contenido y `truncated` es `true`.

Parámetros de consulta:
- `namespace` — namespace desde el que inyectar (predeterminado: `global`)

Respuesta:
```json
{
  "content": "## company-standards (company-values)\n...\n## api-contracts (architecture)\n...\n- [semantic] Our auth service uses JWT...\n",
  "truncated": false,
  "total_results": 42,
  "categories_count": 2,
  "memories_count": 10
}
```

Acceder a una memoria vía `memory://{id}` incrementa su recuento de accesos y programa un volcado diferido.

### `memory://inject/{hint}` — Inyección de Sesión Condicionada por Relevancia

Una variante parametrizada de `memory://inject` que selecciona la sección de
memorias por **relevancia híbrida a una pista** proporcionada por el llamador (una
frase de tarea, nombre de repo o tema) en lugar de por recencia:

- La pista es un segmento de ruta URI: decodificada una vez, recortada y limitada a
  500 caracteres (el mismo límite que `search`/`recall` aplican a una consulta),
  antes de dirigir la búsqueda híbrida sobre el namespace resuelto.
- La selección reutiliza el mismo ranking compuesto/RRF, el mismo filtrado de
  expiración y el mismo límite top-K (`defaults.auto_inject_limit`) que una llamada
  normal a `search`/`recall`. A diferencia de la ruta sin pista, una lectura con
  pista **registra acceso** en las memorias seleccionadas — es un recall en todo
  sentido relevante.
- Si el proveedor de embeddings no está disponible, la selección degrada con
  elegancia a la rama de texto completo — el payload igual se produce, solo sin la
  contribución semántica.
- Una pista vacía (en blanco tras recortarla) recae en el comportamiento de
  recencia descrito arriba.
- **Supresión de casi-duplicados**: cuando `auto_inject.dedup_suppression` es
  `true` (predeterminado), se omite un candidato cuya similitud vectorial con una
  memoria ya seleccionada supere `deduplication.similarity_threshold`, y el
  presupuesto liberado pasa al siguiente candidato distinto. **Las memorias
  fijadas están exentas de esto en ambas direcciones**: dos memorias fijadas
  casi-duplicadas se inyectan ambas (nunca se suprimen entre sí), y una memoria
  fijada nunca suprime — ni es suprimida por — un candidato seleccionado por
  relevancia que resulte ser casi-duplicado de ella.

Ejemplo: `memory://inject/deploy%20to%20production` condiciona la selección a
"deploy to production".

La forma de la respuesta es idéntica a `memory://inject`.

### Fijar Memorias para Inyección Garantizada

Tanto `memory://inject` como `memory://inject/{hint}` seleccionan normalmente su
sección de memorias por recencia o relevancia, lo que significa que un hecho
concreto solo llega al contexto inyectado si resulta bien clasificado — una regla
operativa crítica ("usa siempre pnpm, nunca npm") puede desaparecer silenciosamente
si nada la ha referenciado recientemente y no coincide con la pista actual. **Fijar
(pin)** cierra esa brecha: una memoria fijada se incluye siempre en la sección de
memorias, sin importar su posición por recencia o relevancia.

- **Se establece vía `remember`** en el momento de escribir (`pinned: true`/`false`)
  — en un `UPDATE` de dedup, omitir `pinned` conserva el estado de fijado existente
  de la memoria, de modo que una corrección de contenido no la desfija
  silenciosamente; pásalo explícitamente para cambiarlo.
- **Se establece vía `tag`** como un interruptor dedicado y ligero
  (`pinned: true`/`false`) que no toca el contenido ni requiere volver a enviarlo.
- **Limitado por namespace**: `defaults.pin_limit_per_namespace` (predeterminado
  `20`) limita cuántas memorias pueden fijarse a la vez, aplicado al escribir.
  Fijar más allá del límite devuelve `INVALID_INPUT`; desfija una primero para
  hacer sitio.
- **Usa el presupuesto de memorias existente** (la parte
  `auto_inject.memory_budget_fraction`) — no hay una partición aparte. Si el
  contenido fijado por sí solo supera esa parte, se trunca por elemento como
  cualquier otro contenido y se establece el flag `truncated` del payload.
- **Exenta de la supresión de casi-duplicados** en ambas direcciones (ver arriba).
- **Sin efecto en `search`/`recall`**: `pinned` nunca aparece en `SearchResult` ni
  influye en el ranking u orden — esto es deliberadamente distinto del nivel de
  retención `T0`, que solo afecta a la retención/ranking y no ofrece ninguna
  garantía de inclusión en inject por sí mismo. Una memoria puede ser `T0` y
  fijada, `T0` y no fijada, o cualquier nivel y fijada — ambos son ortogonales.
- **Interruptor de apagado**: `auto_inject.pinned_enabled: false` (predeterminado
  `true`) desactiva por completo el paso de inclusión de fijadas — ambas
  plantillas de inject se comportan como si ninguna memoria estuviera fijada. El
  límite por namespace se sigue aplicando al escribir independientemente de este
  interruptor.
- **Duradera**: el estado de fijado se persiste en el payload de Qdrant y se
  restaura mediante `repair --mode from-qdrant` y la sincronización entre
  dispositivos, de modo que sobrevive a una reconstrucción de SQLite.

### `memory://{id}/revisions` — Historial de Revisiones

Devuelve el historial de revisiones registrado de una memoria, más reciente primero, bajo las mismas reglas de visibilidad que `memory://{id}` (`NOT_FOUND` para una memoria desconocida o excluida por visibilidad). Solo las memorias T0 acumulan revisiones (ver [Historial de Revisiones T0](#historial-de-revisiones-t0)), por lo que otras capas devuelven una lista vacía.

Respuesta:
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

`revisions` se ensambla dentro de `defaults.max_response_chars` de la misma forma que
los `results` de `recall` — `truncated: true` marca una respuesta que tuvo que omitir
revisiones finales (más antiguas) en una memoria con un historial largo.

Para un cliente stdio sin soporte de recursos, use en su lugar la herramienta `revisions_list` (los mismos datos — ver [Referencia de Herramientas MCP](#referencia-de-herramientas-mcp)).

---

## Prompts MCP

BHGBrain declara la capacidad MCP `prompts` y sirve dos prompts vía
`ListPrompts`/`GetPrompt`, junto a sus herramientas y recursos:

| Prompt | Argumentos | Descripción |
|---|---|---|
| `bootstrap-interview` | `section` (opcional, `1`–`10`) | Guía la entrevista de bootstrap a través de la herramienta `bootstrap`. Omitir `section` da una visión general de todas las secciones; especificarla salta directamente a las preguntas de esa sección. Una `section` fuera de rango o no entera se rechaza como un error JSON-RPC InvalidParams. |
| `session-context` | `hint` (opcional) | Devuelve el mismo bloque de contexto `memory://inject` (o `memory://inject/{hint}` cuando se da `hint`) con presupuesto, como un único mensaje de prompt, para preparar una nueva sesión. |

Ambos prompts devuelven un único mensaje con rol `user`. Para clientes sin soporte
de prompts, la misma funcionalidad es accesible directamente a través de la
herramienta `bootstrap` y el recurso `memory://inject` respectivamente — los
prompts son una capa de descubribilidad, no un comportamiento nuevo.

Ejemplo:

```json
// Listar los prompts disponibles
{ "method": "prompts/list" }

// Saltar directamente a la sección 3 de la entrevista de bootstrap
{ "method": "prompts/get", "params": { "name": "bootstrap-interview", "arguments": { "section": "3" } } }

// Obtener el bloque de contexto de sesión, sesgado hacia un tema
{ "method": "prompts/get", "params": { "name": "session-context", "arguments": { "hint": "deploy to production" } } }
```

---

## Incorporación

BHGBrain ofrece tres formas de construir tu perfil de trabajo, desde totalmente guiada hasta importación por lotes.

### Opción 1: Herramienta de Bootstrap Interactiva (Recomendado)

La herramienta MCP `bootstrap` conduce una entrevista con estado de 10 secciones directamente dentro de BHGBrain. Rastrea el progreso, almacena memorias a medida que avanzas, y admite pausar/reanudar entre sesiones.

```json
// Iniciar (o reanudar) la entrevista
{ "name": "bootstrap", "arguments": { "action": "start" } }

// Enviar respuestas para una sección
{ "name": "bootstrap", "arguments": { "action": "submit", "section": 1, "answers": "Jane Doe, CTO at Acme Corp..." } }

// Consultar el progreso
{ "name": "bootstrap", "arguments": { "action": "status" } }

// Rehacer una sección — reset es destructivo (elimina permanentemente las
// memorias de la sección) y requiere un valor de confirmación exacto
{ "name": "bootstrap", "arguments": { "action": "reset", "section": 3, "confirm": "RESET" } }
```

La herramienta devuelve las preguntas de la siguiente sección después de cada envío, para que el agente pueda conducir la conversación de forma natural. Las sesiones persisten en SQLite — puedes cerrar tu cliente y retomar donde lo dejaste.

### Opción 2: Importación de Perfil por Lotes

Si ya tienes un documento de perfil completado (de un bootstrap anterior, una wiki, o notas estructuradas), usa la herramienta `import` para ingerirlo de una sola vez:

```json
// Importar un perfil de bootstrap de 10 secciones
{ "name": "import", "arguments": { "format": "profile", "content": "## 1. Identity & Role\n..." } }

// Importar markdown arbitrario como memorias
{ "name": "import", "arguments": { "format": "freeform", "content": "## Architecture\nWe use microservices..." } }

// Vista previa de lo que se almacenaría sin escribir
{ "name": "import", "arguments": { "format": "profile", "content": "...", "dry_run": true } }
```

La herramienta analiza el documento en memorias discretas con la colección, el nivel, el tipo, la importancia y las etiquetas correctas por sección. Se aplica deduplicación — es seguro reimportar después de actualizaciones.

### Opción 3: Prompt de Bootstrap Manual

`BootstrapPrompt.txt` contiene un prompt de entrevista independiente que puedes pegar en cualquier conversación de IA. El agente te entrevista sección por sección y llama a `bhgbrain.remember` para cada dato. Esto funciona con cualquier cliente conectado a MCP sin requerir las herramientas `bootstrap` o `import`.

### Lo que cubre

Los tres métodos recorren las mismas 10 secciones:

| Sección | Lo que captura |
|---|---|
| 1. Identidad y rol | Nombre, títulos, roles principales vs orientados al cliente |
| 2. Responsabilidades | Lo que posees, lo que influencias |
| 3. Objetivos | Prioridades a 30 días, trimestrales, anuales |
| 4. Estilo de comunicación | Cómo quieres que se presente la información |
| 5. Patrones de trabajo | Ventanas de pensamiento estratégico vs ejecución |
| 6. Herramientas y sistemas | Fuentes de verdad, plataformas clave |
| 7. Mapa de empresa y entidades | Cada organización, cliente, producto y relación |
| 8. Estructura GitHub / repositorio | Organizaciones, repos, quién posee qué |
| 9. Mapa de tenant y entorno | Tenants de Azure, dev/staging/prod |
| 10. Reglas operativas | Convenciones de nombres, desambiguación, supuestos predeterminados |

**Las memorias de bootstrap tienen por defecto T0.** El contenido ingestado vía el flujo de bootstrap se etiqueta con el origen apropiado (`agent` para la herramienta bootstrap, `import` para la importación por lotes) y se le asignan niveles según la tabla de mapeo de secciones.

---

## Referencia de la CLI

```bash
# Operaciones de memoria
bhgbrain list                         # Listar memorias recientes (más nuevas primero)
bhgbrain search <query>               # Búsqueda híbrida
bhgbrain show <id>                    # Mostrar detalles completos de una memoria
bhgbrain forget <id>                  # Eliminar una memoria permanentemente

# Gestión de niveles
bhgbrain tier show <id>               # Mostrar nivel, expiración, recuento de accesos de una memoria
bhgbrain tier set <id> <T0|T1|T2|T3> # Cambiar el nivel de retención de una memoria
bhgbrain tier list --tier T0          # Listar todas las memorias en un nivel específico

# Gestión del archivo
bhgbrain archive list                 # Listar resúmenes de memorias archivadas (eliminadas)
bhgbrain archive search <query>       # Buscar en el archivo por texto
bhgbrain archive restore <id>         # Restaurar una memoria archivada como nueva memoria T2

# Estadísticas y diagnósticos
bhgbrain stats                        # Estadísticas de BD, resumen de colecciones
bhgbrain stats --by-tier              # Desglose del recuento de memorias por nivel de retención
bhgbrain stats --expiring             # Mostrar memorias que expiran en los próximos 7 días
bhgbrain health                       # Verificación completa del estado del sistema

# Recolección de basura (archiva + elimina T2/T3 expiradas; T1 se muestra
# como reviewCandidates en lugar de eliminarse; la compactación de Qdrant se
# ejecuta automáticamente cuando la proporción de vectores eliminados de una
# colección afectada supera el umbral configurado — ver
# retention.compaction_deleted_threshold)
bhgbrain gc                           # Ejecutar limpieza
bhgbrain gc --dry-run                 # Mostrar candidatos y elementos de revisión sin eliminar
bhgbrain gc --tier T3                 # Limpiar solo memorias T3

# Destilación de memoria (consolida memorias episódicas T2/T3 en memorias
# semánticas T1 mediante una llamada LLM — ver Destilación de Memoria.
# Desactivada por defecto; requiere retention.distillation.enabled: true
# y una clave API de extracción)
bhgbrain distill                      # Ejecutar destilación
bhgbrain distill --dry-run            # Mostrar clústeres candidatos sin llamar al LLM ni escribir/archivar nada

# Log de auditoría
bhgbrain audit                        # Mostrar entradas de auditoría recientes

# Reparación (recuperación multi-dispositivo)
bhgbrain repair --from-qdrant                # Hidratar SQLite local desde Qdrant (solo memorias del dispositivo actual, por defecto)
bhgbrain repair --from-qdrant --all-devices  # Hidratar desde las memorias de todos los dispositivos, no solo el actual

# Reparación (migración de modelo de embedding — ver Migración de Modelo de Embedding)
bhgbrain repair --re-embed                   # Migrar vectores con marca de embedding obsoleta
bhgbrain repair --re-embed --dry-run         # Previsualizar cuántas filas se re-embeberían
bhgbrain repair --re-embed --include-legacy  # Incluir también filas sin marca alguna
bhgbrain repair --re-embed --batch-size 100  # Ajustar el tamaño de lote (por defecto 50)

# Reparación (marcas vector_synced obsoletas — verificar contra Qdrant, reincrustar solo lo que falta)
bhgbrain repair --reconcile                  # Activar la marca vector_synced de vectores confirmados en Qdrant (sin reincrustar), reconstruir el resto
bhgbrain repair --reconcile --dry-run        # Previsualizar cuántas memorias están marcadas como no sincronizadas

# Gestión de categorías
bhgbrain category list                # Listar todas las categorías
bhgbrain category get <name>          # Mostrar contenido de una categoría
bhgbrain category set <name>          # Establecer/actualizar contenido de una categoría (interactivo)
bhgbrain category delete <name>       # Eliminar una categoría

# Gestión de copias de seguridad
bhgbrain backup create                # Crear una copia de seguridad en el directorio de datos
bhgbrain backup list                  # Listar todas las copias de seguridad conocidas
bhgbrain backup restore <path>        # Restaurar desde un archivo de copia de seguridad .bhgb

# Gestión del servidor
bhgbrain server start                 # Iniciar el servidor MCP
bhgbrain server status                # Verificar si el servidor está en ejecución y en buen estado
bhgbrain server token                 # Generar un nuevo bearer token aleatorio
```

---

## Referencia de Herramientas MCP

BHGBrain expone 21 herramientas MCP (20 cuando `security.expose_admin_tools` es
`false`, el valor predeterminado, que oculta `repair` para MCP). Todas las herramientas
validan la entrada con esquemas Zod y devuelven JSON estructurado. Los errores usan un
sobre consistente:

```json
{
  "error": {
    "code": "INVALID_INPUT | NOT_FOUND | CONFLICT | AUTH_REQUIRED | RATE_LIMITED | EMBEDDING_UNAVAILABLE | INTERNAL",
    "message": "Descripción legible por humanos",
    "retryable": true
  }
}
```

Un fallo imprevisto se informa como `INTERNAL`. Es `retryable: false` cuando una
dependencia externa (Qdrant o el proveedor de embeddings) rechazó la solicitud de forma
permanente con un HTTP 4xx distinto de `408`/`429`: reintentar la misma llamada no puede
tener éxito; consulte el evento `tool_error` del log del servidor para ver la causa. Los
demás fallos imprevistos siguen siendo `retryable: true`.

> **Cambios incompatibles (1.35.0):**
> - **Acciones de operador ocultas por defecto:** `security.expose_admin_tools` es
>   `false` por defecto. `repair` ya no se lista ni se puede llamar vía MCP o REST, y
>   `backup` ya no acepta `action: "restore"` de llamadores MCP o REST (usa
>   `bhgbrain repair` y `bhgbrain backup restore <path>`, o establece
>   `security.expose_admin_tools: true`). `backup create` y `backup list` siguen siendo llamables.
> - **Lecturas movidas a herramientas de solo lectura:** `collections` `list`,
>   `category` `list`/`get`, `revisions` `list`, `review` `list` y `relate` `list` se
>   eliminaron de esas herramientas de escritura y ahora son `collections_list`,
>   `category_get` (pasa `name` para una categoría, omítelo para listar todas),
>   `revisions_list`, `review_list` y `relate_list`. Llamar a una acción eliminada
>   devuelve `INVALID_INPUT` nombrando las acciones restantes.
> - **Indicaciones de destrucción exactas:** `remember`, `import`, `review` y
>   `consolidate` ahora declaran `destructiveHint: true` (ver la regla abajo). Los
>   clientes que piden confirmación antes de herramientas destructivas ahora la
>   pedirán antes de `remember` e `import`.

**Títulos y anotaciones:** cada herramienta declara un `title` legible por humanos y
`annotations` de comportamiento MCP (`readOnlyHint`, `destructiveHint`,
`idempotentHint` y `openWorldHint: false` — cada herramienta opera sobre el almacén
local, nunca sobre un dominio externo abierto). **Regla de anotación:** una herramienta
es `readOnlyHint: true` solo si ninguna de sus acciones cambia datos almacenados
(`recall`, `search`, `collections_list`, `category_get`, `revisions_list`,
`review_list`, `relate_list`; las herramientas de solo lectura omiten `destructiveHint`
e `idempotentHint`). Una herramienta de escritura es `destructiveHint: true` si alguna
de sus acciones puede eliminar o sobrescribir contenido almacenado sin forma de
recuperarlo mediante las propias herramientas del servidor (`remember`, `import`,
`forget`, `collections`, `category`, `backup`, `bootstrap`, `revisions`, `review`,
`consolidate`) — por ejemplo, `remember` e `import` ejecutan el pipeline de escritura,
que elimina permanentemente sin archivar una memoria invalidada o contradicha, y
`review archive` / `consolidate merge` conservan solo un stub de resumen/etiquetas.
Las herramientas de escritura cuyos cambios pueden deshacerse o reaplicarse mediante
las herramientas del servidor son `destructiveHint: false` (`tag`, `feedback`,
`relate`, `repair`).

**Instrucciones del servidor:** en ambos transportes (stdio y Streamable HTTP `/mcp`),
el servidor devuelve una cadena `instructions` en el resultado `server/discover` de MCP
para clientes `2026-07-28` y en el resultado `initialize` de MCP para clientes de la era
`2025` (1.272 caracteres, presupuesto ≤ 1.500). Le indica al modelo qué almacena BHGBrain,
que llame a `recall` antes de responder preguntas que dependan de sesiones anteriores,
que prefiera `search` para coincidencia de palabras clave/texto completo, un modo
específico o memorias archivadas, que guarde hechos y decisiones duraderos con
`remember` (no charla transitoria ni secretos), que un `remember` que corrige puede
reemplazar una memoria anterior, y que las acciones destructivas requieren la solicitud
del usuario. También indica los **valores predeterminados de namespace**: `remember`,
`recall`, `search`, `collections`, `collections_list`, `review_list` y `consolidate`
usan `global` por defecto; `bootstrap` e `import` usan `profile` (pasa
`namespace: "profile"` a `recall`/`search` para encontrar lo que guardaron);
`forget`, `tag`, `revisions`, `revisions_list`, `review`, `feedback`, `relate` y
`relate_list` buscan por `id` sin argumento de namespace; `category`, `category_get`,
`backup` y `repair` no están acotados por namespace.

**outputSchema:** todas las herramientas declaran un `outputSchema` con raíz
`type: "object"` que describe la forma de su `structuredContent`, de modo que los
clientes MCP pueden validar y tipar los resultados en lugar de solo parsear el bloque
de texto como JSON. Las herramientas con una sola forma de resultado usan un esquema
de objeto simple; las cuyo resultado varía según la acción, el modo o la opción
(`collections`, `category`, `category_get`, `backup`, `bootstrap`, `import`, `review`,
`relate`, `repair`, `consolidate`) usan `anyOf` con una rama titulada por forma (nunca
`oneOf`, porque formas como `create` y `delete` de `collections` se solapan). Cada rama
deja `additionalProperties` abierto. Una prueba de conformidad con un cliente SDK llama
a cada herramienta para cada forma de resultado distinta, y el tamaño de la carga
serializada de `tools/list` está limitado por una prueba.

---

### `remember` — Almacenar una Memoria

Almacena un hecho, decisión o preferencia duradera para sesiones futuras con deduplicación automática, normalización, embedding y clasificación por nivel. Úsalo para conocimiento duradero del usuario o del proyecto, no para charla transitoria ni secretos; una corrección puede reemplazar una memoria anterior. Usa por defecto el namespace `global` y la colección `general`. Por MCP devuelve `{ "results": [{ "id", "summary", "type", "operation", "merged_with_id"?, "created_at" }] }`.

**Entrada:**

| Parámetro | Tipo | Requerido | Predeterminado | Descripción |
|---|---|---|---|---|
| `content` | `string` | **Sí** | — | El contenido a almacenar. Máx. 100.000 caracteres. Los caracteres de control se eliminan. El contenido que coincide con patrones de secretos se rechaza. |
| `namespace` | `string` | No | `"global"` | Alcance del namespace. Patrón: `^[a-zA-Z0-9/-]{1,200}$` |
| `collection` | `string` | No | `"general"` | Colección dentro del namespace. Máx. 100 chars. |
| `type` | `"episodic" \| "semantic" \| "procedural"` | No | `"semantic"` | Tipo de memoria. Influye en la asignación predeterminada de nivel. |
| `tags` | `string[]` | No | `[]` | Etiquetas para filtrado y clasificación. Máx. 20 etiquetas, cada una máx. 100 chars. Patrón: `^[a-zA-Z0-9-]+$`. La memoria almacenada puede incluir etiquetas adicionales auto-derivadas del contenido — ver [Etiquetado Automático](#etiquetado-automático). |
| `category` | `string` | No | — | Adjuntar a un slot de categoría (implica nivel T0). Máx. 100 chars. |
| `importance` | `number (0–1)` | No | `0.5` | Puntuación de importancia. Los valores más altos se priorizan en la limpieza de obsolescencia. |
| `source` | `"cli" \| "api" \| "agent" \| "import"` | No | `"cli"` | Fuente de la memoria. Afecta al nivel predeterminado (p.ej., agent+procedural → T1). |
| `retention_tier` | `"T0" \| "T1" \| "T2" \| "T3"` | No | auto-asignado | Anulación explícita del nivel. Tiene precedencia sobre todas las heurísticas. |
| `pinned` | `boolean` | No | `false` en ADD; se conserva en UPDATE | Fija esta memoria para que siempre se incluya en los payloads de `memory://inject`, limitado por `defaults.pin_limit_per_namespace` (predeterminado 20). En un `UPDATE` de dedup, omitir `pinned` conserva el estado de fijado existente de la memoria — pásalo explícitamente para cambiarlo. Superar el límite por namespace al fijar una memoria nueva devuelve `INVALID_INPUT`. |
| `origin` | `object` | No | `null` | Procedencia del contenido proporcionada por el llamador: `{ session_id?, tool?, repo?, branch? }`, todos los campos strings libres opcionales (máx. 200/100/200/200 chars respectivamente). Las claves desconocidas se rechazan. Distinto del campo de identidad de vector `embedding_model` — ver [Procedencia del Contenido](#procedencia-del-contenido). En un `UPDATE` de dedup, omitir `origin` conserva la procedencia existente de la memoria; pasarlo la reemplaza. |
| `confidence` | `number (0–1)` | No | por `source` (ver abajo) | Cuánto confiar en el contenido de esta memoria. Toma el valor predeterminado de `pipeline.default_confidence[source]` (configuración, predeterminados `cli: 1.0, api: 1.0, agent: 0.7, import: 0.5`) si se omite. En un `UPDATE` de dedup, el valor fusionado es `max(existente, entrante)` — una segunda confirmación nunca reduce la confianza. Ver [Procedencia del Contenido](#procedencia-del-contenido). |

**El contenido largo se rechaza, no se convierte silenciosamente en un "vector mush":** el contenido más largo que `pipeline.long_content_threshold_chars` (configuración, predeterminado `8.000` caracteres ≈ 1–2 páginas) se rechaza con un error `INVALID_INPUT` que indica el recuento de caracteres, el umbral y la solución: llame a `import` con `format: "freeform"` en su lugar, o divida el contenido en llamadas `remember` más pequeñas. Esto es intencional: incrustar varios miles de palabras como un solo vector produce un "vector mush" de baja calidad que coincide débilmente con muchas consultas no relacionadas en lugar de coincidir fuertemente con una sola. El límite absoluto de 100.000 caracteres de la tabla anterior sigue aplicándose como techo absoluto, pero `long_content_threshold_chars` es el límite que los llamantes alcanzarán primero.

**Salida:**

```json
{
  "id": "3f4a1b2c-...",
  "summary": "Our auth service uses JWT with 1h expiry",
  "type": "semantic",
  "operation": "ADD",
  "created_at": "2026-03-15T12:00:00Z"
}
```

> **Nota sobre el sobre MCP (desde v1.17.0):** el objeto/array mostrado arriba (y en
> el ejemplo multi-candidato de abajo) es lo que `handleRemember` devuelve
> internamente, y exactamente lo que `POST /tool/:name` (REST) sigue devolviendo.
> Sobre el **transporte MCP** (stdio y Streamable HTTP `/mcp`), la respuesta de
> `CallTool` normaliza un resultado exitoso a `{ "results": [...] }` — un array de un
> elemento para un solo candidato, varios elementos cuando la extracción
> multi-candidato divide el contenido — tanto en `structuredContent` como en el
> bloque de texto JSON, de modo que un único `outputSchema` puede describir ambos
> casos. Un parser frágil del lado MCP que espere el objeto desnudo debe actualizarse
> para leer `results[0]` (o iterar sobre `results`); los clientes REST no se ven
> afectados.

`operation` es uno de:
- `ADD` — nueva memoria creada
- `UPDATE` — memoria similar existente fue actualizada (contenido fusionado; para memorias no T0 el contenido previo no se conserva como revisión)
- `DELETE` — una memoria existente que el nuevo contenido invalida o contradice fue eliminada permanentemente (no archivada) y reemplazada por la nueva
- `NOOP` — duplicado exacto o casi exacto; se devuelve la memoria existente

Para operaciones `UPDATE` y `DELETE`, `merged_with_id` contiene el ID de la memoria que fue actualizada o reemplazada. Debido a que una llamada `remember` puede eliminar permanentemente una memoria existente, `remember` está anotada con `destructiveHint: true`.

**Extracción multi-candidato:** cuando `pipeline.extraction_enabled` es `true`
(predeterminado `false`) y el contenido tiene al menos `pipeline.extraction_min_chars`
de longitud, `remember` puede dividir contenido con múltiples hechos en varias
memorias candidatas atómicas mediante una llamada LLM, cada una deduplicada/clasificada
de forma independiente. En ese caso la herramienta devuelve un **array JSON** con los
mismos objetos por candidato mostrados arriba — una entrada por candidato — en lugar
de un solo objeto:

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

Cualquier fallo de extracción (error de red, timeout, respuesta malformada/vacía)
recurre de forma transparente a la respuesta de objeto único actual — la extracción
nunca bloquea ni hace fallar una llamada a `remember`. Cualquier llamador que asuma
que `remember` siempre devuelve un solo objeto debe actualizarse para distinguir entre
array y objeto antes de habilitar `extraction_enabled`.

**Ejemplos:**

```json
// Almacenar una decisión arquitectónica (T0)
{
  "content": "Authentication uses JWT tokens signed with RS256. Public keys are rotated every 90 days and published at /.well-known/jwks.json",
  "type": "semantic",
  "tags": ["auth", "jwt", "architecture"],
  "importance": 0.9,
  "retention_tier": "T0"
}

// Almacenar el resultado de una reunión (T2, asignado automáticamente)
{
  "content": "Sprint 14 retrospective: team agreed to add integration tests before merging new endpoints",
  "type": "episodic",
  "tags": ["sprint", "retrospective"],
  "source": "agent"
}

// Almacenar un runbook (T1 vía tipo procedural)
{
  "content": "## Deployment Runbook\n1. Run `npm run build`\n2. Push to staging\n3. Run smoke tests\n4. Tag release\n5. Deploy to prod",
  "type": "procedural",
  "tags": ["deployment", "runbook"],
  "source": "import",
  "importance": 0.8
}
```

---

### `recall` — Recall Semántico

Recupera memorias activas por similitud semántica (vectorial) a una consulta en lenguaje natural, filtradas opcionalmente por colección, tipo, etiquetas, rango de fechas o enlaces de un salto. Prefiere `recall` antes de responder preguntas que dependan de sesiones anteriores; usa [`search`](#search--búsqueda-multi-modo) cuando necesites palabras clave, modos de texto completo/híbrido o memorias archivadas. Namespace predeterminado: `global`. Devuelve `{ "results": [...], "truncated" }`.

**Entrada:**

| Parámetro | Tipo | Requerido | Predeterminado | Descripción |
|---|---|---|---|---|
| `query` | `string` | **Sí** | — | Consulta de recall. Máx. 500 caracteres. |
| `namespace` | `string` | No | `"global"` | Namespace en el que buscar. |
| `collection` | `string` | No | — | Filtrar a una colección específica. Omitir para buscar en la colección predeterminada. |
| `type` | `"episodic" \| "semantic" \| "procedural"` | No | — | Filtrar resultados a un tipo de memoria específico. Empujado hacia el almacén, de modo que `limit` cuenta memorias coincidentes. |
| `tags` | `string[]` | No | — | Filtrar a memorias con al menos una etiqueta coincidente (coincidencia de cualquiera). Empujado hacia el almacén, de modo que `limit` cuenta memorias coincidentes. Coincide por igual con etiquetas proporcionadas por el llamador y auto-derivadas — ver [Etiquetado Automático](#etiquetado-automático). |
| `limit` | `integer (1–20)` | No | `5` | Número máximo de resultados. |
| `min_score` | `number (0–1)` | No | `0.6` | Puntuación mínima de similitud coseno, aplicada a `semantic_score` (no al `score` fusionado/ajustado). Los resultados por debajo de este umbral se excluyen. |
| `after` | `string (fecha-hora ISO 8601)` | No | - | Solo incluye memorias con `created_at >= after` (inclusivo). Filtra por tiempo de creación, no por `updated_at`. Se empuja hacia el almacén para que `limit` cuente memorias coincidentes. |
| `before` | `string (fecha-hora ISO 8601)` | No | - | Solo incluye memorias con `created_at <= before` (inclusivo). Filtra por tiempo de creación, no por `updated_at`. Se empuja hacia el almacén para que `limit` cuente memorias coincidentes. |
| `follow_links` | `boolean` | No | `false` | También devuelve los vecinos a un salto de cada resultado (bordes creados con la herramienta `relate`, en ambas direcciones, todas las relaciones). Las entradas añadidas se marcan con `linked_from`/`link_relation`/`link_direction` para que un cliente distinga un vecino expandido de una coincidencia directamente relevante; véase `relate` más abajo. |

**Salida:**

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

Cada resultado también incluye `origin`/`confidence` (ver [Procedencia del
Contenido](#procedencia-del-contenido) bajo `remember`) — `origin` es `null` cuando
la memoria se escribió sin uno; `confidence` toma el valor predeterminado por
fuente cuando el llamador lo omitió.

Con `follow_links: true`, los vecinos a un salto de cada resultado base se añaden
después de los resultados base (sin reducir nunca cuántos resultados base permite
`limit`), deduplicados frente al conjunto base y entre sí, y limitados a `limit`
entradas añadidas en total. Las entradas añadidas llevan `score: 0` (un marcador de
posición, no una puntuación de relevancia — la misma convención que usa
`include_archived` de `search`) además de `linked_from` (el id del resultado base),
`link_relation` y `link_direction` (`"outgoing"` si el resultado base es el origen del
borde, `"incoming"` si es el destino). Un vecino ya archivado se omite.

`results` se ensambla dentro de `defaults.max_response_chars` (predeterminado
`50000`): los resultados grandes (campos `content` largos, un `limit` alto) se
incluyen uno a uno hasta ese presupuesto de caracteres, y `truncated: true` marca una
respuesta que tuvo que dejar fuera resultados finales para mantenerse dentro de él —
`results.length` puede entonces ser menor que `limit` aunque existieran más
coincidencias. Esto es distinto del filtrado por `min_score`/filtros, que `recall` no
puede distinguir de un conjunto de resultados genuinamente pequeño; un llamador que
necesite cada coincidencia a pesar de un presupuesto amplio debería en su lugar
acotar la consulta o reducir `limit`.

---

### `forget` — Eliminar una Memoria

Elimina permanentemente una memoria y su vector por UUID, sin archivo, creando una entrada de auditoría. Úsala solo cuando el usuario pida eliminar una memoria concreta; para eliminar una colección entera usa `collections` con `action: "delete"`. Encuentra la memoria por ID en todos los namespaces (sin argumento `namespace`). Devuelve `{ "deleted", "id" }`.

**Entrada:**

| Parámetro | Tipo | Requerido | Descripción |
|---|---|---|---|
| `id` | `string (UUID)` | **Sí** | El ID de la memoria a eliminar. |

**Salida:**

```json
{
  "deleted": true,
  "id": "3f4a1b2c-..."
}
```

Devuelve el error `NOT_FOUND` si el ID no existe o ya está archivado.

---

### `search` — Búsqueda Multi-Modo

Busca memorias en modo `semantic`, `fulltext` (palabra clave/BM25) o `hybrid` (predeterminado), opcionalmente con `include_archived: true` para añadir coincidencias de resúmenes archivados. Prefiere `search` para términos exactos, un modo elegido o memorias archivadas; usa [`recall`](#recall--recall-semántico) para búsqueda semántica con filtros de tipo/etiqueta o vecinos enlazados. Namespace predeterminado: `global`. Devuelve `{ "results": [...], "degraded", "truncated" }`.

**Entrada:**

| Parámetro | Tipo | Requerido | Predeterminado | Descripción |
|---|---|---|---|---|
| `query` | `string` | **Sí** | — | Consulta de búsqueda. Máx. 500 caracteres. |
| `namespace` | `string` | No | `"global"` | Namespace en el que buscar. |
| `collection` | `string` | No | — | Filtrar a una colección específica. |
| `mode` | `"semantic" \| "fulltext" \| "hybrid"` | No | `"hybrid"` | Algoritmo de búsqueda. |
| `limit` | `integer (1–50)` | No | `10` | Número máximo de resultados. |
| `include_archived` | `boolean` | No | `false` | También busca en memorias archivadas (ver [Decaimiento, Limpieza y Archivado](#decaimiento-limpieza-y-archivado)) mediante coincidencia de términos en el resumen/etiquetas: cada término de la consulta separado por espacios debe coincidir con el resumen conservado o las etiquetas (subcadena sin distinción de mayúsculas por término); una consulta sin términos no devuelve nada. Las coincidencias se añaden después de los resultados activos, marcadas con `archived: true`, y nunca reducen cuántos resultados activos permite `limit`. Las coincidencias archivadas no se registran como acceso. |
| `after` | `string (fecha-hora ISO 8601)` | No | - | Solo incluye memorias con `created_at >= after` (inclusivo). Filtra por tiempo de creación, no por `updated_at`. Se empuja hacia el almacén vectorial/de texto completo — el primer filtro empujado hacia el almacén en `search`. |
| `before` | `string (fecha-hora ISO 8601)` | No | - | Solo incluye memorias con `created_at <= before` (inclusivo). Filtra por tiempo de creación, no por `updated_at`. Se empuja hacia el almacén vectorial/de texto completo. |

**Salida:** Misma estructura que `recall` — `{ "results": [...], "truncated": false }` — pero sin la compuerta `min_score`, admitiendo hasta 50 resultados, y con un campo adicional `degraded` (`true` cuando el modo híbrido recurrió solo a texto completo). Las coincidencias archivadas (cuando `include_archived: true`) llevan `archived: true`, usan el resumen conservado como `content` y no tienen un `score` significativo (son coincidencias de términos en metadatos, no resultados clasificados). `results` está sujeto al mismo presupuesto `defaults.max_response_chars` y a la misma semántica de `truncated` documentada arriba en `recall`.

---

### `tag` — Gestionar Etiquetas

Añade o elimina etiquetas de una memoria existente, o la fija/desfija para `memory://inject` sin cambiar su contenido ni su embedding. Úsala para organizar y curar memorias tras guardarlas; los cambios son reversibles (`destructiveHint: false`). Encuentra la memoria por ID en todos los namespaces. Devuelve `{ "id", "tags" }` con la lista de etiquetas actualizada.

**Entrada:**

| Parámetro | Tipo | Requerido | Predeterminado | Descripción |
|---|---|---|---|---|
| `id` | `string (UUID)` | **Sí** | — | Memoria a etiquetar. |
| `add` | `string[]` | No | `[]` | Etiquetas a añadir. Máx. 20 etiquetas totales tras la fusión. |
| `remove` | `string[]` | No | `[]` | Etiquetas a eliminar. |
| `pinned` | `boolean` | No | sin cambios | Fija (`true`) o desfija (`false`) esta memoria, independientemente de las etiquetas — un interruptor dedicado para el fijado de inyección que no requiere volver a enviar el contenido. Omítelo para dejar el estado de fijado sin cambios. Fijar una memoria aún no fijada cuando el namespace ya está en `defaults.pin_limit_per_namespace` devuelve `INVALID_INPUT`. |

**Salida:**

```json
{
  "id": "3f4a1b2c-...",
  "tags": ["auth", "architecture", "jwt"]
}
```

Devuelve `INVALID_INPUT` si añadir etiquetas excedería el límite de 20 etiquetas, o si fijar excedería `defaults.pin_limit_per_namespace`.

---

### `collections` — Gestionar Colecciones

Gestiona colecciones de memorias en un namespace (predeterminado: `global`). `action: "create"` registra una colección para `remember` o `import`; `action: "delete"` la elimina (pasa `force: true` para eliminar permanentemente también sus memorias). Devuelve `{ "ok", "namespace", "name" }` en `create`, más `deleted_memory_count` en `delete`. Para listar colecciones y recuentos, usa [`collections_list`](#collections_list--listar-colecciones).

**Entrada:**

| Parámetro | Tipo | Requerido | Predeterminado | Descripción |
|---|---|---|---|---|
| `action` | `"create" \| "delete"` | **Sí** | — | Acción a realizar. |
| `namespace` | `string` | No | `"global"` | Contexto del namespace. |
| `name` | `string` | Requerido para `create`/`delete` | — | Nombre de la colección. Máx. 100 chars. |
| `force` | `boolean` | No | `false` | Requerido para eliminar una colección no vacía (elimina todas las memorias). |

**Salida de `create`:**
```json
{ "ok": true, "namespace": "global", "name": "architecture" }
```

**Salida de `delete`:**
```json
{ "ok": true, "namespace": "global", "name": "architecture", "deleted_memory_count": 10 }
```

**Importante:** Eliminar una colección no vacía sin `force: true` devuelve un error `CONFLICT`:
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

### `collections_list` — Listar Colecciones

Solo lectura (`readOnlyHint: true`). Lista las colecciones de un namespace
(predeterminado: `global`) con su recuento de memorias activas. Úsala antes de crear
una colección o elegir un filtro `collection` para `remember`, `recall` o `search`.
Devuelve `{ "collections": [{ "name", "count" }], "truncated" }`.

**Entrada:**

| Parámetro | Tipo | Requerido | Predeterminado | Descripción |
|---|---|---|---|---|
| `namespace` | `string` | No | `"global"` | Ámbito del namespace. |

**Salida:**
```json
{
  "collections": [
    { "name": "general", "count": 42 },
    { "name": "architecture", "count": 10 }
  ],
  "truncated": false
}
```

El resultado se ensambla dentro de `defaults.max_response_chars` de la misma forma
que los `results` de `recall`; `truncated: true` marca una respuesta que tuvo que
omitir colecciones finales en un namespace con un número inusualmente grande de
ellas.

---

### `category` — Gestionar Categorías de Política

Establece o elimina categorías de política persistentes — bloques de contexto siempre
disponibles que se anteponen a cada payload `memory://inject`. Para leer una categoría
o listarlas todas, usa la herramienta de solo lectura
[`category_get`](#category_get--leer-categorías-de-política).

**Entrada:**

| Parámetro | Tipo | Requerido | Descripción |
|---|---|---|---|
| `action` | `"set" \| "delete"` | **Sí** | Acción a realizar. |
| `name` | `string` | **Sí** | Nombre de la categoría. Máx. 100 chars. |
| `slot` | `"company-values" \| "architecture" \| "coding-requirements" \| "custom"` | No (predeterminado `"custom"` en `set`) | Tipo de slot de categoría. |
| `content` | `string` | Requerido para `set` | Contenido de la categoría. Máx. 100.000 caracteres. |

**Salida de `set`:** Devuelve el registro completo de categoría (igual que `category_get` con `name`). Sobrescribe el contenido existente en el sitio sin conservar el contenido previo.

**Salida de `delete`:**
```json
{ "ok": true, "name": "coding-standards" }
```

---

### `category_get` — Leer Categorías de Política

Solo lectura (`readOnlyHint: true`). Lee el contenido completo de una categoría cuando
se indica `name`, o lista todas las categorías con vistas previas de 200 caracteres
cuando se omite `name`. Úsala para consultar reglas vigentes antes de aplicarlas o
actualizarlas con `category`.

**Entrada:**

| Parámetro | Tipo | Requerido | Predeterminado | Descripción |
|---|---|---|---|---|
| `name` | `string` | No | — | Nombre de la categoría a leer. Omitir para listar todas las categorías. |

**Salida (con `name`):**
```json
{
  "name": "coding-standards",
  "slot": "coding-requirements",
  "content": "## Coding Standards\n\n- Use TypeScript strict mode\n...",
  "revision": 3,
  "updated_at": "2026-03-01T10:00:00Z"
}
```

**Salida (sin `name`):**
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

### `backup` — Copia de Seguridad y Restauración

Crea, lista o restaura copias de seguridad de memorias. Con el valor predeterminado
`security.expose_admin_tools: false`, los llamadores MCP y REST solo pueden usar
`create` y `list`; `restore` es exclusivo de la CLI (`bhgbrain backup restore <path>`)
salvo que se establezca `security.expose_admin_tools: true` (ver
[Exposición de Herramientas de Operador](#exposición-de-herramientas-de-operador)).

**Entrada:**

| Parámetro | Tipo | Requerido | Descripción |
|---|---|---|---|
| `action` | `"create" \| "list" \| "restore"` (`"create" \| "list"` cuando las herramientas de operador están desactivadas) | **Sí** | Acción a realizar. |
| `path` | `string` | Requerido para `restore` | Archivo de copia de seguridad a restaurar: un nombre de archivo de `backup list` o su ruta completa. Debe estar dentro del directorio de copias de seguridad del servidor (`<data_dir>/backups`) para llamadores MCP y REST; la CLI (`bhgbrain backup restore <path>`) acepta cualquier ruta legible. |

Para llamadores MCP y REST, `restore` acepta únicamente un archivo regular dentro de
`<data_dir>/backups` (un nombre de archivo simple o una ruta completa); las rutas
externas (mediante `..` o un enlace simbólico) o los archivos no regulares se rechazan
con `INVALID_INPUT` antes de abrirse, con el mismo mensaje exista o no la ruta externa.
La CLI no tiene restricción de ruta.

**Salida de `create`:**
```json
{
  "path": "/home/user/.bhgbrain/backups/2026-03-15T12-00-00-000Z.bhgb",
  "size_bytes": 2048576,
  "memory_count": 1234,
  "created_at": "2026-03-15T12:00:00Z",
  "missing": false
}
```
La retención de archivos de copia de seguridad (`backup.retention.max_count`/`max_age_days`) se ejecuta automáticamente después de cada `create` exitoso — ver [Creación de una Copia de Seguridad](#creación-de-una-copia-de-seguridad).

**Salida de `list`:**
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
`missing: true` marca una copia de seguridad cuya fila de metadatos ya no tiene un archivo correspondiente en disco, en lugar de presentarla como restaurable.

**Salida de `restore`:**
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
`vector_reconciliation.state` es `"reconciled"` cuando ningún vector tuvo drift real, no queda excedente exclusivo de vectores sin depurar, nada necesita reincrustarse y no quedan marcas `vector_synced` obsoletas (ver más arriba); `"reconciling"` mientras una tarea de fondo acotada reincrusta el subconjunto con drift o faltante, o queda excedente sin depurar como trabajo reintentable; `"pending"` si la propia detección de drift/excedente no pudo completarse. Ver [Restauración desde una Copia de Seguridad](#restauración-desde-una-copia-de-seguridad).

---

### `bootstrap` — Incorporación Interactiva

Ejecuta la entrevista de incorporación con estado de 10 secciones que guarda memorias de perfil (namespace predeterminado: `profile` — pasa `namespace: "profile"` a `recall` o `search` para leer las respuestas guardadas). Admite pausar/reanudar entre sesiones. `start`/`submit` devuelven la sección actual/siguiente con preguntas y progreso (o un resumen de finalización), `status` devuelve progreso `{ "exists", ... }` (con `last_updated` nullable), y `reset` devuelve `{ "section", "message", "memories_removed" }`.

**Entrada:**

| Parámetro | Tipo | Requerido | Predeterminado | Descripción |
|---|---|---|---|---|
| `action` | `"start" \| "submit" \| "status" \| "reset"` | **Sí** | - | La acción a realizar. |
| `section` | `integer (1-10)` | Para submit/reset | - | Número de sección para enviar respuestas o reiniciar. |
| `answers` | `string` | Para submit | - | Tus respuestas para la sección. Máx. 500,000 caracteres. |
| `namespace` | `string` | No | `"profile"` | Ámbito de namespace. |
| `confirm` | `string` | Para reset | - | Debe ser exactamente `"RESET"`. Un valor omitido o incorrecto deja el almacenamiento sin cambios. |

**Acciones:**

- **`start`** — Crea una nueva sesión o reanuda una existente. Devuelve el título, las preguntas y las instrucciones de la primera sección incompleta.
- **`submit`** — Almacena las respuestas como memorias discretas para la sección dada, la marca como completa, y devuelve la siguiente sección.
- **`status`** — Devuelve una visión general del progreso: qué secciones están completas, recuentos de memorias, última actualización.
- **`reset`** — **Destructivo.** Elimina permanentemente todas las memorias de una sección y la marca como pendiente para volver a recolectarla. Requiere `confirm: "RESET"`; un valor omitido o incorrecto es rechazado y no se elimina nada.

**Salida (`start`):**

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

**Notas:**
- Las sesiones se persisten en SQLite — sobreviven a reinicios del cliente.
- Una sesión por namespace. Llamar a `start` en una sesión existente la reanuda.
- Enviar respuestas a una sección ya completa devuelve un error; usa `reset` primero.

---

### `import` — Importación de Perfil por Lotes

Importa un documento `profile` de 10 secciones o `freeform` como memorias discretas, dividiendo texto largo. Namespace predeterminado: `profile` (pasa `namespace: "profile"` a `recall` o `search` para encontrarlas). Devuelve `{ "dry_run", "format", "memories_created", "duplicates_skipped", "collections", "sections_processed"?, "sections_ignored"?, "previews"? (dry run), "failed"?, "failures"? }`.

**Entrada:**

| Parámetro | Tipo | Requerido | Predeterminado | Descripción |
|---|---|---|---|---|
| `format` | `"profile" \| "freeform"` | **Sí** | - | `"profile"` para la salida de bootstrap de 10 secciones, `"freeform"` para markdown arbitrario. |
| `content` | `string` | **Sí** | - | El texto del documento a importar. Máx. 500,000 caracteres. |
| `namespace` | `string` | No | `"profile"` | Ámbito de namespace. |
| `dry_run` | `boolean` | No | `false` | Cuando es `true`, devuelve una vista previa de lo que se almacenaría sin escribir. |

**Salida:**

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

**Notas:**
- `format: "profile"` reconoce encabezados de sección `## N.` y mapea cada uno a la colección, el nivel, el tipo, la importancia y las etiquetas correctas.
- `format: "freeform"` divide por encabezados y límites de párrafo con metadatos por defecto (colección: `general`, nivel: `T2`).
- Se aplica deduplicación vía el pipeline de escritura existente — reimportar contenido idéntico produce `NOOP`, pero contenido que invalida, contradice o coincide estrechamente con una memoria existente puede `DELETE`arla o actualizarla (`UPDATE`, sobrescribir), por lo que `import` está anotada con `destructiveHint: true` (usa `dry_run: true` para previsualizar).
- `dry_run: true` devuelve vistas previas de memorias sin ninguna escritura:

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
- Los encabezados numerados fuera de las 10 secciones mapeadas al almacenamiento (p. ej. un documento escrito contra una plantilla de 12 secciones más antigua) no se descartan silenciosamente — sus números se reportan en `sections_ignored` para que sepas que se omitió contenido en lugar de perderlo sin aviso.
- Si [`remember`](#remember--almacenar-una-memoria) rechazó tu contenido por exceder `pipeline.long_content_threshold_chars`, usa `import` con `format: "freeform"` aquí en su lugar — divide el documento por límites de encabezado/párrafo e incrusta cada fragmento de forma independiente, evitando el problema del vector único y mezclado contra el que protege el umbral de `remember`.
- Un fragmento analizado más largo que `import.max_chunk_chars` (predeterminado `8000`) se divide determinísticamente en piezas de ese tamaño en caracteres, en lugar de incrustarse como un fragmento sobredimensionado o rechazarse por completo — cada pieza sigue convirtiéndose en su propio candidato a memoria.
- Si el recuento de fragmentos resultante (tras cualquier división) supera `import.max_chunks` (predeterminado `500`), toda la llamada — sea dry run o no — se rechaza con `INVALID_INPUT`, indicando el recuento observado y el máximo configurado, antes de realizar ninguna llamada al proveedor de incrustación.
- Las incrustaciones de los fragmentos analizados se solicitan al proveedor en lotes de `import.embedding_batch_size` (predeterminado `100`) en lugar de una solicitud por fragmento, de modo que las llamadas salientes al proveedor escalan según el recuento de fragmentos/tamaño de lote. Si falla la llamada de incrustación de todo un lote, esos fragmentos no se pierden — cada uno recurre a incrustarse individualmente a través de la ruta normal del pipeline de escritura.
- Un fragmento cuya escritura falla por completo (cada candidato de extracción para él fue rechazado) no aborta el resto de la importación: se cuenta en un campo `failed` y se detalla en un array `failures` (`[{ "chunk_index": 4, "error": "..." }]`), ambos presentes solo cuando al menos un fragmento falló.

---

### `revisions` — Revertir Historial de Revisiones de una Memoria

Revierte el contenido de una memoria a una revisión anterior. La visibilidad por namespace se resuelve igual que en `forget` y `tag` (la memoria se busca primero por ID). Solo las memorias T0 acumulan revisiones — ver [Historial de Revisiones T0](#historial-de-revisiones-t0). Para leer el historial, usa la herramienta de solo lectura [`revisions_list`](#revisions_list--listar-revisiones-de-una-memoria).

**Entrada:**

| Parámetro | Tipo | Requerido | Predeterminado | Descripción |
|---|---|---|---|---|
| `action` | `"revert"` | **Sí** | - | Operación a realizar. |
| `id` | `string (UUID)` | **Sí** | - | El ID de la memoria. |
| `revision` | `number` | **Sí** | - | El número de revisión al que revertir. |

**Salida:**

```json
{
  "id": "3f4a1b2c-...",
  "revision": 1,
  "content": "el contenido restaurado"
}
```

**Notas:**
- El revert restaura el contenido de la revisión objetivo por la misma ruta que usa el flujo UPDATE de deduplicación de `remember`: nuevo checksum, vector re-generado, reinsertado en Qdrant. El contenido previo al revert se conserva como una nueva entrada de historial añadida **solo mientras la memoria sea T0** (`StorageManager.updateMemory` solo guarda el contenido previo para T0); revertir una memoria no T0 (por ejemplo tras degradarla con `bhgbrain tier set`) sobrescribe su contenido actual sin instantánea — por eso `revisions` tiene `destructiveHint: true`.
- Un evento de auditoría `REVISE` registra el número de revisión de origen, distinguible del REVISE genérico que el pipeline de escritura registra en cambios de contenido T0 ordinarios.
- El revert requiere el proveedor de embeddings — si no está disponible, el revert falla con `EMBEDDING_UNAVAILABLE` y la memoria queda completamente sin cambios (sin escritura parcial, sin desincronización del vector).
- Revertir a un número de revisión que no existe para la memoria devuelve `NOT_FOUND`.

---

### `revisions_list` — Listar Revisiones de una Memoria

Solo lectura (`readOnlyHint: true`). Lista el historial de revisiones de una memoria, de la más reciente a la más antigua, con el contenido histórico completo de cada revisión. Llámala antes de `revisions` con `action: "revert"` para elegir un número de revisión. Devuelve `{ "id", "revisions": [...], "truncated" }`.

**Entrada:**

| Parámetro | Tipo | Requerido | Predeterminado | Descripción |
|---|---|---|---|---|
| `id` | `string (UUID)` | **Sí** | - | El ID de la memoria. |

**Salida:**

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

Una memoria sin cambios de contenido devuelve un array `revisions` vacío, no un error.
El resultado se ensambla dentro de `defaults.max_response_chars` de la misma forma que
los `results` de `recall` (ver arriba): cada revisión lleva su `content` histórico
completo, y `revisions_per_memory_max` puede configurarse sin límite, por lo que una
memoria con un historial largo puede exceder el presupuesto — `truncated: true` marca
entonces una respuesta en la que se omitieron revisiones finales (más antiguas).

---

### `review` — Disponer la Cola de Revisión y Restaurar Archivo

Dispone memorias de la cola de revisión T1 (`keep`/`archive`) y restaura registros archivados (`restore`). Para listar memorias pendientes de revisión, usa la herramienta de solo lectura [`review_list`](#review_list--listar-la-cola-de-revisión). La revisión de contenido deliberadamente no se duplica aquí — usa la ruta UPDATE de `remember` para eso.

**Entrada:**

| Parámetro | Tipo | Requerido | Predeterminado | Descripción |
|---|---|---|---|---|
| `action` | `"keep" \| "archive" \| "restore"` | **Sí** | - | Operación a realizar. |
| `id` | `string (UUID)` | **Sí** | - | El ID de la memoria. Para `restore`, el ID de la memoria original, buscado en el archivo. |

**Salida (`action: "keep"`):**

```json
{
  "id": "3f4a1b2c-...",
  "review_due": "2027-03-01T00:00:00.000Z",
  "expires_at": "2027-03-01T00:00:00.000Z"
}
```

Confirma que la memoria sigue siendo precisa: extiende tanto `review_due` como `expires_at` según la política de ciclo de vida del nivel de la memoria (reutilizando el mismo cálculo que usan `remember` y la promoción por acceso), sin importar `sliding_window_enabled` — una confirmación humana explícita recibe la extensión completa incluso cuando la renovación pasiva por ventana deslizante está deshabilitada. Registra un evento de auditoría `REVISE` que anota una confirmación de revisión. Devuelve `NOT_FOUND` si la memoria no existe.

**Salida (`action: "archive"`):**

```json
{ "id": "3f4a1b2c-...", "archived": true }
```

Enruta la memoria por la misma transición de archivado que usa el GC: su vector y enlaces se eliminan, su fila se borra de `memories` tras `memory_archive` conservar solo resumen, etiquetas, nivel y estadísticas de acceso (el `content` completo **no** se conserva), y se registra un evento de auditoría `ARCHIVE`. Devuelve `NOT_FOUND` si el ID nunca existió, y `CONFLICT` si ya está archivado. Como el contenido completo no se puede recuperar mediante las herramientas del servidor, `review` está anotada con `destructiveHint: true`.

**Salida (`action: "restore"`):**

```json
{
  "id": "9c2e5f10-...",
  "restored_from": "3f4a1b2c-...",
  "archive_id": 42,
  "restored": true
}
```

Recrea una memoria activa a partir del resumen y las etiquetas conservados en el registro de archivo, en el nivel original — un **stub con procedencia**, no una resurrección: el contenido y el vector originales nunca se conservaron, así que el contenido de la memoria restaurada es su resumen archivado, etiquetado con sus etiquetas originales más una etiqueta marcadora `restored-from-archive`, y re-embebido para que participe en la búsqueda. La fila de archivo se conserva (no se elimina), a diferencia del comando `archive restore` de la CLI. Registra un evento de auditoría `RESTORE` que enlaza el origen del archivo. Devuelve `NOT_FOUND` si no existe un registro de archivo para el ID dado.

---

### `review_list` — Listar la Cola de Revisión

Solo lectura (`readOnlyHint: true`). Lista memorias T1 no archivadas pendientes de revisión en un namespace (predeterminado: `global`), de vencimiento más antiguo primero, con paginación por cursor. Úsala para encontrar memorias que `keep` o `archive` con `review`. Devuelve `{ "items": [...], "cursor" }`.

**Entrada:**

| Parámetro | Tipo | Requerido | Predeterminado | Descripción |
|---|---|---|---|---|
| `days` | `integer (0–3650)` | No | `0` | Ventana de anticipación en días más allá de "vencido ahora". `0` devuelve solo memorias ya vencidas. |
| `namespace` | `string` | No | `"global"` | Ámbito de namespace. |
| `limit` | `integer (1–100)` | No | `20` | Tamaño de página. |
| `cursor` | `string` | No | — | Cursor de paginación devuelto por una llamada `review_list` anterior. |

**Salida:**

```json
{
  "items": [
    {
      "id": "3f4a1b2c-...",
      "namespace": "global",
      "collection": "general",
      "summary": "Runbook de despliegue para el servicio de pagos",
      "tags": ["deployment", "runbook"],
      "retention_tier": "T1",
      "review_due": "2026-03-01T00:00:00.000Z",
      "expires_at": "2026-03-01T00:00:00.000Z"
    }
  ],
  "cursor": "2026-03-01T00:00:00.000Z|3f4a1b2c-..."
}
```

Los elementos son memorias T1 no archivadas cuyo `review_due` es en o antes de "ahora + `days`", devueltas en orden de vencimiento más antiguo primero. `cursor` es `null` cuando una página devuelve menos de `limit` elementos; pásalo de vuelta como entrada `cursor` para obtener la siguiente página.

---

### `feedback` — Registrar la Utilidad de un Recuerdo

Registra si una memoria previamente devuelta por `recall` o `search` resultó
realmente útil, como un evento inmutable en una tabla dedicada `recall_feedback`
vinculada a la memoria. **Esta versión es puramente aditiva**: no tiene efecto sobre
el ranking, el ciclo de vida, ni sobre ningún resultado de `recall`/`search`/`review`
— no existe agregación, ni superficie de lectura/listado, ni acoplamiento con el
ranking o el ciclo de vida. Los eventos se recopilan para que un cambio futuro pueda
ajustar los pesos de `search.ranking`, las tasas de decaimiento y los umbrales de
deduplicación con base en evidencia en lugar de valores por defecto elegidos por
inspección.

**Entrada:**

| Parámetro | Tipo | Requerido | Predeterminado | Descripción |
|---|---|---|---|---|
| `id` | `string (UUID)` | **Sí** | - | El ID de la memoria de un resultado previo de `recall`/`search`. |
| `useful` | `boolean` | **Sí** | - | Si el resultado fue útil. |
| `query` | `string (máx. 500 caracteres)` | No | - | La consulta que produjo este resultado, conservada para análisis futuro. No se valida contra ninguna llamada previa. |
| `score` | `number (0-1)` | No | - | El score observado por quien llama para este resultado, conservado para análisis futuro. |

**Salida:**

```json
{
  "id": "3f4a1b2c-...",
  "useful": true,
  "recorded_at": "2026-03-01T00:00:00.000Z"
}
```

Busca la memoria de la misma manera que `tag`/`forget` (solo filas activas) y
devuelve `NOT_FOUND` si no existe, incluyendo un ID que solo existe en el archivo.
`query`/`score` se almacenan exactamente como se proporcionan — `null` cuando se
omiten, nunca un valor predeterminado inventado — y no se contrastan contra ninguna
llamada real previa de `recall`/`search`, el mismo modelo de confianza que `tag`/
`forget` ya extienden a cualquier `id` proporcionado por quien llama. Múltiples
eventos de feedback para la misma memoria se conservan cada uno como fila distinta;
ninguno sobrescribe uno anterior. Registrar feedback nunca modifica los campos
propios de la memoria referenciada (`access_count`, `importance`, `retention_tier`,
`review_due`, `updated_at` permanecen inalterados).

---

### `relate` — Conectar Memorias con Bordes Tipados

Conecta memorias con bordes tipados y dirigidos — una relación general, autorada por
quien llama, junto al puntero automático de reemplazo `merged_from` de la pipeline de
escritura (que `relate` deja intacto). Se admiten cinco relaciones: `refines`,
`contradicts`, `derived_from`, `about_same_entity`, `follows`. Los bordes se almacenan
dirigidos (`from_id` → `to_id`), pero `relate_list` y `follow_links` de `recall` (véase arriba)
recorren ambas direcciones, así que las relaciones conceptualmente simétricas
(`contradicts`, `about_same_entity`) se comportan de forma simétrica en la práctica.
Tanto `add` como `remove` pueden deshacerse con la llamada contraria, así que `relate`
es `destructiveHint: false`. Para listar bordes, usa la herramienta de solo lectura
[`relate_list`](#relate_list--listar-enlaces-de-una-memoria).

**Entrada:**

| Parámetro | Tipo | Requerido | Predeterminado | Descripción |
|---|---|---|---|---|
| `action` | `"add" \| "remove"` | **Sí** | — | La operación a realizar. |
| `from_id` | `string (UUID)` | **Sí** | — | ID de la memoria origen. |
| `to_id` | `string (UUID)` | **Sí** | — | ID de la memoria destino. Debe diferir de `from_id`. |
| `relation` | `"refines" \| "contradicts" \| "derived_from" \| "about_same_entity" \| "follows"` | **Sí** | — | Tipo de borde. |

**Salida (`action: "add"`):**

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

Idempotente: volver a añadir un borde idéntico a uno ya existente (mismos `from_id`,
`to_id` y `relation`) devuelve la fila existente con `created: false` en lugar de dar
error o crear un duplicado. Devuelve `NOT_FOUND` si alguna de las dos memorias no
existe, e `INVALID_INPUT` si `from_id === to_id` o si las dos memorias pertenecen a
namespaces distintos (los enlaces entre colecciones dentro del mismo namespace están
permitidos).

**Salida (`action: "remove"`):**

```json
{ "removed": true, "from_id": "3f4a1b2c-...", "to_id": "9c2e5f10-...", "relation": "refines" }
```

Elimina el borde nombrado (recreable con `add`). Devuelve `NOT_FOUND` si no existe.

Eliminar una memoria (mediante `forget`, o la acción `archive` de `review`) elimina en
cascada cada borde que la referenciaba, de modo que `memory_links` nunca conserva una
referencia colgante a una memoria inexistente. No se registra ninguna nueva
`AuditOperation` para `relate` — la propia tabla de bordes, con `created_at`/
`created_by` en cada fila, es el registro duradero.

---

### `relate_list` — Listar Enlaces de una Memoria

Solo lectura (`readOnlyHint: true`). Lista los bordes tipados conectados a una memoria, en ambas direcciones por defecto, filtrados opcionalmente por `relation` o `direction`. Funciona con memorias activas y archivadas. Devuelve `{ "id", "links": [...] }`.

**Entrada:**

| Parámetro | Tipo | Requerido | Predeterminado | Descripción |
|---|---|---|---|---|
| `id` | `string (UUID)` | **Sí** | — | La memoria cuyos bordes se listan. |
| `relation` | `"refines" \| "contradicts" \| "derived_from" \| "about_same_entity" \| "follows"` | No | — | Filtro opcional por tipo de borde. |
| `direction` | `"from" \| "to" \| "both"` | No | `"both"` | Filtra bordes por dirección relativa a `id`. |

**Salida:**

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

Devuelve todos los bordes que tocan a `id`, en cualquier dirección salvo que
`direction` la restrinja, cada uno marcado `outgoing` (`id` es `from_id`) o `incoming`
(`id` es `to_id`). Usa la búsqueda que incluye archivados, así que los bordes de una
memoria a punto de archivarse siguen siendo listables. Devuelve `NOT_FOUND` si `id` no
existe.

---

### `repair` — Recuperar filas de SQLite, migrar marcas obsoletas o verificar vectores sin sincronizar

Repara el estado local desde fuentes externas. `mode: "from-qdrant"` (predeterminado)
recupera memorias desde Qdrant a la base de datos SQLite local — se usa para
configuración multi-dispositivo, recuperación de pérdida de datos o incorporación de
nuevos dispositivos. `mode: "re-embed"` migra memorias cuya marca de embedding
difiere del `embedding.provider`/`embedding.model` activo — ver
[Migración de Modelo de Embedding](#migración-de-modelo-de-embedding). `mode: "reconcile"`
vuelve a comprobar contra Qdrant las memorias marcadas como `vector_synced = 0`: las filas
cuyo vector existe con checksum/marca coincidentes recuperan su marca sin reincrustación, y
solo los vectores realmente ausentes se reincrustan — la ruta del producto que limpia
marcadas sin sincronizar obsoletas en una base de datos en vivo (por ejemplo, tras
restaurar una copia cuya imagen las traía). Ver también
[Reparación y Recuperación](#reparación-y-recuperación).

> **Acción de operador:** oculta para llamadores MCP y REST salvo que
> `security.expose_admin_tools: true` esté configurado (`false` por defecto). Ejecuta
> `bhgbrain repair --from-qdrant`, `bhgbrain repair --re-embed` o
> `bhgbrain repair --reconcile` desde la línea de comandos (ver
> [Exposición de Herramientas de Operador](#exposición-de-herramientas-de-operador)).

**Entrada:**

| Parámetro | Tipo | Requerido | Predeterminado | Descripción |
|---|---|---|---|---|
| `mode` | `"from-qdrant" \| "re-embed" \| "reconcile"` | No | `"from-qdrant"` | Qué operación de reparación ejecutar. |
| `dry_run` | `boolean` | No | `false` | Cuando es `true`, reporta lo que cambiaría sin hacer cambios. |
| `device_id` | `string` | No | — | (solo `from-qdrant`) Filtrar la recuperación a memorias creadas por un dispositivo específico. Mutuamente excluyente con `all_devices`. |
| `all_devices` | `boolean` | No | `false` | (solo `from-qdrant`) Recuperar explícitamente memorias de todos los dispositivos. Mutuamente excluyente con `device_id`. Este es también el comportamiento predeterminado cuando no se proporciona ninguno de los dos campos. |
| `include_legacy` | `boolean` | No | `false` | (solo `re-embed`) Incluir también filas heredadas sin marca de embedding alguna, no solo filas con un modelo distinto. |
| `batch_size` | `number` | No | `50` | (`re-embed`, `reconcile`) Memorias procesadas por lote (1-500). |

**Salida (`mode: "from-qdrant"`):**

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
Cuando se pasa `device_id`, `device_id_filter` contiene ese ID y `all_devices` es `false`, y `skipped_device_filter` indica cuántos puntos omitió el filtro. `errors` se omite cuando está vacío, o es un array de cadenas de error (`["Failed to insert ...: ..."]`) cuando falló alguna página o fila.

**Notas:**
- Solo los puntos con `content` en su payload de Qdrant pueden recuperarse. Las memorias pre-1.3 sin contenido en Qdrant se reportan como `skipped_no_content`.
- Las memorias recuperadas preservan su `device_id` original del payload de Qdrant. Si no existe `device_id` en el payload, se usa el ID del dispositivo local.
- Las memorias recuperadas también preservan la identidad de embedding (si existe) que su vector de origen ya tenía marcada, en lugar de reclamar la identidad de la configuración activa — la recuperación reconstruye metadatos para un vector existente, no produce uno nuevo.
- Pasar tanto `device_id` como `all_devices: true` se rechaza como entrada inválida.
- Después de la recuperación, ejecuta `npm run build` y reinicia el servidor si es necesario. Las memorias recuperadas están inmediatamente disponibles para búsqueda y recall.

**Salida (`mode: "re-embed"`, `dry_run: true`):**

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

(`expected_identity` es `null` cuando aún no se ha adoptado ninguna identidad.)

**Salida (`mode: "re-embed"`, `dry_run: false`):**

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

**Notas:**
- La selección se basa en la propia marca, por lo que una ejecución interrumpida se reanuda de forma segura — las filas ya re-marcadas con la identidad activa simplemente dejan de coincidir en la siguiente llamada.
- Un fallo de embed/upsert por memoria se aísla (se cuenta en `failed`, se deja para una ejecución futura) en lugar de abortar todo el lote.
- `converged: true` significa que no quedan filas con marca obsoleta (dentro del alcance de `include_legacy` solicitado); la identidad esperada del almacén se actualiza y la degradación de salud `embedding` se resuelve de inmediato, sin reinicio.
- Disponible desde la CLI independientemente de `security.expose_admin_tools`: `bhgbrain repair --re-embed [--include-legacy] [--batch-size <n>] [--dry-run]`.

**Salida (`mode: "reconcile"`, `dry_run: true`):**

```json
{
  "mode": "reconcile",
  "dry_run": true,
  "unsynced_vectors": 24
}
```

**Salida (`mode: "reconcile"`, `dry_run: false`):**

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

**Notas:**
- `verified` cuenta las filas cuyo vector existente en Qdrant fue confirmado (checksum y marca de embedding coincidentes) y cuya marca `vector_synced` se activó — sin ninguna llamada al proveedor de embeddings por ellas (antes de activar la marca también se escribe el payload de metadatos actual del punto, de modo que un payload quedado obsoleto por una actualización de metadatos fallida se actualiza en lugar de quedar oculto tras la marca).
- `re_embedded` cuenta las filas cuyo vector faltaba realmente o tenía drift, y se reconstruyó a partir del contenido de SQLite en la misma ejecución.
- `failed` cuenta solo las filas que la pasada de reconstrucción no pudo re-embeber: las filas cuya lectura de marcas falló en la verificación permanecen sin sincronizar y son reintentadas por la pasada de reconstrucción en la misma ejecución, así que nunca se cuentan dos veces.
- La pasada de verificación está acotada (tamaño de lote, tiempo y tope de lotes) y es reanudable: una ejecución interrumpida simplemente retoma las filas sin sincronizar restantes en la siguiente invocación. Ambas pasadas comparten un único presupuesto de 60 s, pero la pasada de verificación puede usar como máximo la mitad — la pasada de reconstrucción posterior recibe siempre al menos 30 s, de modo que las filas que realmente necesitan reconstrucción se reconstruyen en la misma ejecución en lugar de gastar todo el presupuesto en lecturas de sellos que se repiten idénticamente en la siguiente llamada. El progreso se informa a lo largo de ambas pasadas.
- Disponible desde la CLI independientemente de `security.expose_admin_tools`: `bhgbrain repair --reconcile [--batch-size <n>] [--dry-run]`.

---

### `consolidate` — Descubrimiento y fusión de clústeres de duplicados

Descubre y fusiona memorias *existentes* casi duplicadas — cierra la brecha del lado de lectura que la deduplicación en tiempo de escritura deja abierta. La deduplicación (ver [Deduplicación](#deduplicación)) solo compara una escritura entrante con lo ya almacenado; nada mira *hacia atrás* entre las memorias que ya existen. Las importaciones y las escrituras durante una ventana degradada (una interrupción del proveedor de embeddings que recurre a una heurística de checksum/Jaccard más laxa) suelen dejar casi duplicados que la deduplicación en tiempo de escritura no puede detectar después del hecho, estructuralmente. `action: "list"` explora un namespace/colección en busca de clústeres de memorias casi duplicadas usando una consulta de similitud por punto acotada y paginada (nunca una comparación exhaustiva por pares); `action: "merge"` consolida un clúster explícito, elegido por un humano, en una memoria objetivo, reutilizando la misma transición de archivado que usa la herramienta `review` por cada origen. No existe una ruta de fusión automática o programada — `merge` siempre requiere un `target_id` y `source_ids` explícitos.

**Entrada:**

| Parámetro | Tipo | Requerido | Por defecto | Descripción |
|---|---|---|---|---|
| `action` | `"list" \| "merge"` | **Sí** | - | Qué operación realizar. |
| `namespace` | `string` | No | `"global"` | Alcance de namespace. |
| `collection` | `string` | No | `"general"` | Alcance de colección. Los clústeres nunca abarcan varias colecciones. |
| `cursor` | `string` | No | - | (solo `list`) Cursor de paginación devuelto por una llamada `list` anterior. |
| `min_cluster_size` | `integer (>= 2)` | No | `2` | (solo `list`) Los clústeres más pequeños que este valor se descartan del resultado. |
| `target_id` | `string (UUID)` | Requerido para `merge` | - | La memoria en la que se fusiona cada origen. El contenido y el embedding quedan sin cambios. |
| `source_ids` | `array<string (UUID)>` | Requerido para `merge` | - | IDs de memoria que se fusionan en `target_id` y se archivan. No debe incluir `target_id`. |

**Salida (`action: "list"`):**

```json
{
  "clusters": [
    {
      "members": [
        {
          "id": "3f4a1b2c-...",
          "summary": "Runbook de despliegue del servicio de pagos",
          "tags": ["deployment", "runbook"],
          "importance": 0.7,
          "access_count": 4,
          "updated_at": "2026-02-01T00:00:00.000Z"
        },
        {
          "id": "9c2e5f10-...",
          "summary": "Runbook de despliegue del servicio de pagos (v2)",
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

Las memorias se agrupan en un clúster cuando están conectadas, dentro de la página explorada, por una arista de similitud igual o superior a `consolidation.similarity_threshold` (por defecto `0.9` — deliberadamente por debajo de los umbrales de UPDATE de la deduplicación en tiempo de escritura, de modo que `list` muestra candidatos que la propia deduplicación no habría fusionado automáticamente). `suggested_target` es **solo una sugerencia**: el miembro con mayor `importance` (los empates se resuelven por `access_count`, y luego por el `updated_at` más reciente). `merge` nunca infiere `target_id` a partir de ella — quien llama debe indicarla explícitamente. `cursor` es `null` en cuanto la página explorada es menor que `consolidation.max_scan_per_call`; devuélvelo para continuar la exploración a través de varias llamadas.

Las búsquedas de vecinos que requiere una página explorada se ejecutan con como máximo
`consolidation.neighbor_discovery_concurrency` (por defecto `8`) en curso a la vez —
acotado para que una página grande ni serialice una búsqueda a la vez ni dispare todas
las de la página a la vez. Si el reparto sigue en curso una vez transcurrido
`consolidation.neighbor_discovery_deadline_ms` (por defecto `10000`), `list` regresa
antes de tiempo con un `cursor` no nulo que retoma justo después del último miembro
cuyos vecinos se resolvieron — un miembro que la fecha límite dejó fuera no se incluye
en ningún clúster en esa llamada, y se retoma (con una búsqueda de vecinos nueva) en la
siguiente llamada a `list` usando ese cursor.

**Salida (`action: "merge"`):**

```json
{ "target_id": "3f4a1b2c-...", "merged": ["9c2e5f10-..."], "failed": [], "failures": [] }
```

Si tiene éxito, los `tags` del objetivo pasan a ser la unión de sus propias etiquetas y las de todos los orígenes, su `importance` pasa a ser el máximo entre el objetivo y todos los orígenes, y su campo `merged_from` registra cada id de origen fusionado (separados por comas, añadidos a cualquier valor previo — una memoria puede ser objetivo de más de una consolidación a lo largo de su vida). Cada origen se archiva mediante la misma transición que usa la acción `archive` de `review`: se eliminan el vector y los enlaces, solo se conservan resumen/etiquetas/nivel en `memory_archive`, y se registra un evento de auditoría `ARCHIVE` con `action: "consolidate"` y `merged_into` señalando el objetivo. Tampoco se guarda instantánea de los `tags`/`importance` previos del objetivo, por lo que `consolidate` está anotada con `destructiveHint: true` — el contenido completo de los orígenes no se puede recuperar mediante las herramientas del servidor (`review restore` devuelve solo un stub de resumen). Se rechaza con `INVALID_INPUT` si `target_id` aparece en `source_ids` o si un origen pertenece a un namespace/colección distinto al del objetivo (en ese caso no se archiva nada), y con `NOT_FOUND` si un id de origen nunca existió. Un origen ya archivado se omite silenciosamente en lugar de rechazarse, de modo que reintentar una llamada `merge` que tuvo éxito parcial es seguro. Si el archivado de un origen falla a mitad de camino, los arrays `merged`/`failed` de la respuesta distinguen qué tuvo éxito y qué no — el origen fallido queda activo, no archivado y sin eliminar a la vez.

---

## Docker

BHGBrain proporciona soporte oficial de Docker con dos modos de despliegue: Qdrant autoalojado (contenedor sidecar) y Qdrant Cloud (externo).

### Inicio Rápido

```bash
# 1. Copia y configura el entorno (opcional — un .env faltante ya no aborta
#    el inicio; aún necesitas OPENAI_API_KEY para los embeddings).
cp .env.example .env
# Edita .env con tu OPENAI_API_KEY y otras configuraciones

# 2a. Qdrant autoalojado (incluye el sidecar de Qdrant)
docker compose --profile self-hosted up

# 2b. Qdrant Cloud (sin sidecar, configura BHGBRAIN_QDRANT_URL en .env)
docker compose up
```

El servidor está disponible en `http://localhost:3721` (publicado solo en el
loopback del host por defecto). Verifica la salud con:

```bash
curl http://localhost:3721/health/live
```

El propio `HEALTHCHECK` del contenedor sondea `/health/live` por la misma razón: se
ejecuta sin credenciales, y la instantánea diagnóstica completa `/health` requiere
autenticación Bearer (ver [Salud y Métricas](#salud-y-métricas)).

### Valores de Seguridad por Defecto

El contenedor vincula la API a `0.0.0.0` para que el puerto publicado sea alcanzable, y
está **autenticado por defecto**:

- Si `BHGBRAIN_TOKEN` no está definido, el entrypoint **genera un token bearer** en
  el primer inicio y lo persiste en `/data/bhgbrain-token` (modo de archivo solo para
  el propietario). El valor del token nunca se escribe en los logs del contenedor —
  solo la ruta donde se guardó —, de modo que `docker compose logs` por sí solo nunca
  puede filtrar una credencial válida. Recupéralo con:

  ```bash
  docker compose exec bhgbrain cat /data/bhgbrain-token
  ```

- Provee tu propio token estable configurando `BHGBRAIN_TOKEN` en `.env`:

  ```bash
  echo "BHGBRAIN_TOKEN=$(openssl rand -hex 24)" >> .env
  ```

- El puerto publicado se mapea al loopback del host (`127.0.0.1:3721:3721`), por lo que la API
  no es alcanzable por LAN de forma predeterminada. Cambia el mapeo en `docker-compose.yml` para
  exponerla externamente.

- El sidecar de Qdrant del perfil `self-hosted` es solo loopback por la misma razón
  (`127.0.0.1:6333:6333`) — Qdrant no tiene autenticación propia configurada en este
  stack, por lo que de lo contrario cada vector/payload almacenado sería alcanzable
  para cualquiera en la LAN. Amplía su mapeo de puerto solo detrás de tu propio proxy
  inverso o firewall autenticado.

- Para ejecutar intencionalmente **sin** autenticación, configura
  `BHGBRAIN_ALLOW_UNAUTHENTICATED=true` (el servidor registra una advertencia; no
  recomendado para vinculaciones que no sean loopback).

El contenedor también se ejecuta como un usuario no root (`node`).

La imagen también establece `NODE_ENV=production` como defensa adicional (elimina la
sobrecarga del modo de desarrollo de Express). Esto no es lo que evita que las
respuestas de error filtren stack traces — eso lo garantiza el middleware de error
JSON terminal en cualquier entorno, contenedor o no —, pero es de todas formas un
valor por defecto sensato para una imagen en tiempo de ejecución.

### Perfiles de Compose

| Comando | Qué se ejecuta |
|---------|-----------|
| `docker compose --profile self-hosted up` | BHGBrain + sidecar de Qdrant (puerto 6333) |
| `docker compose up` | Solo BHGBrain (conéctate a Qdrant Cloud vía variables de entorno) |

### Variables de Entorno de Docker

Estas variables de entorno `BHGBRAIN_*` sobrescriben los valores de `/data/config.json` (`$BHGBRAIN_DATA_DIR/config.json`) cuando están definidas. Cualquier otro ajuste — como `embedding.provider`, `embedding.azure.resource_name`, `llm.base_url` o `security.expose_admin_tools` — solo existe en el archivo: edita `/data/config.json` y reinicia el contenedor.

| Variable | Campo de configuración | Valor por defecto en el contenedor | Descripción |
|----------|-------------|---------------------|-------------|
| `BHGBRAIN_DATA_DIR` | `data_dir` | `/data` | Ruta del volumen del contenedor |
| `BHGBRAIN_HTTP_HOST` | `transport.http.host` | `0.0.0.0` | Dirección de vinculación |
| `BHGBRAIN_HTTP_PORT` | `transport.http.port` | `3721` | Puerto HTTP |
| `BHGBRAIN_QDRANT_MODE` | `qdrant.mode` | `embedded` | `embedded` o `external` |
| `BHGBRAIN_QDRANT_URL` | `qdrant.external_url` | — | URL del endpoint de Qdrant |
| `BHGBRAIN_REQUIRE_LOOPBACK` | `security.require_loopback_http` | `false` | Restricción de loopback |
| `BHGBRAIN_ALLOW_UNAUTHENTICATED` | `security.allow_unauthenticated_http` | `false` | Omitir verificación de autenticación |
| `BHGBRAIN_LOG_LEVEL` | `observability.log_level` | `info` | Verbosidad de logs |

Además de las variables de entorno de ejecución existentes: `OPENAI_API_KEY`, `BHGBRAIN_TOKEN`, `QDRANT_API_KEY`, `BHGBRAIN_DEVICE_ID`.

### Volumen

El volumen `/data` (`BHGBRAIN_DATA_DIR`) persiste la base de datos SQLite (`brain.db`), `config.json`, las copias de seguridad (`backups/`) y el token bearer generado (`bhgbrain-token`) entre reinicios del contenedor. Como la imagen no pasa `--config`, **`/data/config.json`** se escribe en el primer arranque y se lee en cada arranque posterior — edita `/data/config.json` (a través de un montaje bind del host como `/opt/bhgbrain/data/config.json`, o dentro del contenedor) y reinicia el contenedor para que los ajustes del archivo surtan efecto.

### Bootstrap en el Primer Inicio

Cuando un contenedor inicia con un volumen `/data` vacío y se conecta a una instancia de Qdrant que ya tiene memorias, BHGBrain hidrata automáticamente la base de datos SQLite local desde Qdrant vía `bootstrapFromQdrant()`. No se necesita ningún paso manual de `repair`. Esta hidratación automática es intencionalmente no acotada por dispositivo — recupera las memorias de todos los dispositivos hacia la base de datos nueva y vacía. Ejecutar `bhgbrain repair --from-qdrant` manualmente después de esto, por defecto, solo recupera las memorias del dispositivo actual (pasa `--all-devices` para ampliarlo); ver [Referencia de la CLI](#referencia-de-la-cli).

### Construcción de la Imagen

```bash
docker build -t bhgbrain .
```

La imagen usa una compilación multi-etapa sobre `node:22-slim` (~200MB de tamaño final). El healthcheck usa el `fetch()` nativo de Node.js — no se requiere `curl`.

### VM de Azure con Tailscale

Para ejecutar un único servidor compartido en una VM Linux de Azure al que sus dispositivos acceden de forma privada a través de una tailnet de [Tailscale](https://tailscale.com), sin puertos de entrada abiertos a Internet, siga **[docs/deploy-azure-vm-tailscale.md](docs/deploy-azure-vm-tailscale.md)** (guía en inglés). Cubre la creación de la VM, la instalación de Docker y Tailscale, un archivo compose preparado para ese diseño ([`deploy/azure-vm/docker-compose.yml`](deploy/azure-vm/docker-compose.yml)), las reglas de acceso de Tailscale, la conexión del cliente MCP de cada dispositivo y la operación diaria (redespliegues, copias de seguridad, rotación del token).

---

## Actualización

### 1.36 → 1.37 (autenticación Entra de Azure para Foundry)

**No se requiere migración manual.** Todas las instalaciones existientes
conservan los modos de credencial `"api-key"` por defecto y se comportan
exactamente como antes.

- **Llamadas a Azure AI Foundry sin clave.** Con `embedding.azure.auth: "entra"`,
  el proveedor de embeddings de Azure envía un token de Microsoft Entra de la
  identidad administrada en lugar del encabezado `api-key`, y
  `AZURE_FOUNDRY_API_KEY` no se lee. Con `llm.auth: "entra"` lo mismo aplica a
  cada función de chat (extracción, resumen, rerank, expansión de consultas,
  detección de contradicciones, distillation) contra `llm.base_url` (en Foundry,
  los modelos de las funciones deben ser nombres de despliegue). Nuevo apartado
  de configuración `entra`: `scope` (por defecto
  `https://cognitiveservices.azure.com/.default`) y `client_id` (por defecto
  null = identidad asignada por el sistema). La identidad necesita el rol
  **Cognitive Services OpenAI User** en la cuenta;
  `scripts/azure/Deploy-AzureFoundry.ps1 -ManagedIdentityPrincipalId <id> [-ChatModel <modelo>] [-DisableKeyAuth]`
  la aprovisiona y escribe la configuración. Nueva dependencia de ejecución
  `@azure/identity`.
- Ver [Azure Entra ID (identidad administrada)](#azure-entra-id-identidad-administrada).

### 1.35 → 1.36 (MCP 2026-07-28 y SDK v2)

**Cambio de dependencia (sin migración de configuración ni de datos):** BHGBrain ahora
sirve la revisión MCP **`2026-07-28`** sobre **MCP TypeScript SDK v2**, reemplazando
`@modelcontextprotocol/sdk` por **`@modelcontextprotocol/server`** y
**`@modelcontextprotocol/node`** en tiempo de ejecución (y **`@modelcontextprotocol/client`**
para pruebas). La configuración existente y las memorias almacenadas no necesitan cambios.

- **Ambas eras del protocolo en un mismo endpoint:** los clientes `2026-07-28` se
  conectan sin handshake (`server/discover`, encabezados `MCP-Protocol-Version`,
  `Mcp-Method` y `Mcp-Name` validados contra el cuerpo en cada solicitud, `400` ante
  discrepancia o versión no compatible). Los clientes de la era `2025` (como `2025-11-25`)
  siguen funcionando sin estado tanto en HTTP (respuestas `application/json`, sin
  `Mcp-Session-Id`, `405` en `GET`/`DELETE`) como en stdio.
- **Cancelación y progreso:** `import`, `repair` (`from-qdrant` y `re-embed`),
  `consolidate list` y `backup create` se detienen en el siguiente punto seguro ante
  desconexión o cancelación del cliente, registrando `tool_cancelled` con
  `units_completed`. `import` y `repair` envían `notifications/progress` cuando el
  llamador proporciona `_meta.progressToken`.
- **Observabilidad y caché:** nuevo evento de registro `mcp_request` y contador
  `bhgbrain_mcp_requests_total{era}` (`modern`/`legacy`), `status="cancelled"` en
  `bhgbrain_tool_calls_total`, y `cacheScope: "public"`, `ttlMs: 300000` en resultados
  de listas/descubrimiento `2026-07-28` (`resources/read` permanece `private`, `0`).
- **Nota para clientes (`Client` de SDK v2):** un `Client` v2 usa por defecto
  `versionNegotiation.mode: 'legacy'`; pase `{ versionNegotiation: { mode: 'auto' } }`
  (o `{ mode: { pin: '2026-07-28' } }`) para negociar `2026-07-28`. Claude Code negocia
  `2026-07-28` (`modern`); Kimi CLI actualmente se conecta como `2025-11-25` (`legacy`),
  que se atiende en el mismo endpoint.

**Rollback:** vuelva a desplegar la imagen/paquete anterior; no se migra ningún dato ni
configuración en ninguna dirección.

### 1.34 → 1.35 (Acciones de Operador y Separación de Herramientas de Solo Lectura)

**Cambios incompatibles:**

1. **Acciones de operador solo por CLI por defecto (`security.expose_admin_tools: false`).**
   `repair` ya no se lista ni se puede llamar vía MCP/REST, y `backup` vía MCP/REST
   acepta solo `create` y `list` (`restore` se rechaza con `INVALID_INPUT`). Ejecuta
   `bhgbrain backup restore <path>` y `bhgbrain repair --re-embed` /
   `bhgbrain repair --from-qdrant` desde el shell, o establece
   `{ "security": { "expose_admin_tools": true } }` en `config.json` para restaurar la
   superficie MCP/REST anterior. `backup create` y `backup list` no cambian, y las
   copias programadas/de CLI no se ven afectadas. Ver
   [Exposición de Herramientas de Operador](#exposición-de-herramientas-de-operador)
   (incluida la nota de reversión sobre eliminar `security.expose_admin_tools` de un
   `config.json` recién escrito antes de degradar la versión).
2. **Lecturas movidas de cinco herramientas de escritura a cinco herramientas de solo lectura:**
   - `collections` `list` → `collections_list`
   - `category` `list` / `get` → `category_get` (omite `name` para listar todas)
   - `revisions` `list` → `revisions_list`
   - `review` `list` → `review_list`
   - `relate` `list` → `relate_list`

   Llamar a una acción eliminada en la herramienta de escritura ahora falla la
   validación con `INVALID_INPUT` nombrando las acciones restantes. `backup`,
   `bootstrap` y `consolidate` conservan su acción `list`.
3. **Las anotaciones ahora coinciden con el código:** `remember`, `import`, `review` y
   `consolidate` declaran `destructiveHint: true`. Los clientes que confirman llamadas
   a herramientas destructivas empezarán a pedir confirmación antes de `remember` e `import`.

---

### 1.34.14 → 1.34.15 (Validación HTTP de Origin y Host)

**Incompatible en un caso:** un servidor sin autenticación (sin `BHGBRAIN_TOKEN`) al que se accede por un nombre no loopback — por ejemplo, un contenedor abierto (`BHGBRAIN_ALLOW_UNAUTHENTICATED=true`) al que se accede en una LAN como `http://nas:3721` — ahora responde `403 FORBIDDEN` hasta que ese nombre se añada a `security.allowed_hosts` en `config.json`. Los servidores con token Bearer y los clientes de CLI/agente que no envían cabecera `Origin` no necesitan cambios de configuración; `/health/live` y `/health/ready` siguen exentos de la verificación de `Host`. Ver [Verificación de Origin y Host](#seguridad).

**Nota de reversión:** el servidor solo escribe `config.json` en el primer arranque (o cuando cambia `device.id`). Un `config.json` escrito por primera vez por 1.34.15 contiene `security.allowed_origins` y `security.allowed_hosts`, que el esquema estricto de versiones anteriores rechaza; si reviertes a una versión anterior, elimina esas dos claves de `config.json`.

### 1.3 → 1.4 (Resiliencia y Observabilidad)

**No se requiere migración manual.** Todas las funciones nuevas usan valores por defecto retrocompatibles.

Novedades:

- **Circuit breakers** para OpenAI y Qdrant. Cuando los fallos consecutivos superan el umbral (5 por defecto), el circuit breaker se abre y corta las solicitudes en cortocircuito durante 30 segundos antes de sondear la recuperación. Los estados son visibles en el endpoint de salud (campo `circuitBreakers`). Configúralo vía `resilience.circuit_breaker` en `config.json`.
- **Proveedor de embedding Azure.** Se añadió soporte para Azure AI Foundry (endpoint de embeddings compatible con Azure OpenAI). Configura `embedding.provider: "azure-foundry"` y provee `embedding.azure.resource_name` y la variable de entorno `AZURE_FOUNDRY_API_KEY`.
- **Guía de despliegue de Azure.** Trata `embedding.model` como el nombre del despliegue de Azure, valida la calidad de recuperación en un namespace o colección canario antes de la transición, y revierte cambiando `embedding.provider` de vuelta a `"openai"` y reiniciando el proceso.
- **Métricas de percentiles.** Las métricas de histograma ahora emiten sufijos `_p50`, `_p95` y `_p99` junto a los `_avg` y `_count` existentes.
- **Fortalecimiento de la reconciliación post-restauración.** `backup.restore` ahora adquiere una protección a prueba de fallos vía `beginRestoreOperation()`, aísla los errores de reconciliación de vectores por paso, y vuelca el progreso incrementalmente. Un fallo del almacén de vectores durante la reconciliación devuelve una disponibilidad degradada en lugar de un fallo total de la restauración.
- **Enrutamiento de logs en stdio.** Los logs estructurados de pino se redirigen a stderr cuando `--stdio` está activo, previniendo la corrupción del handshake JSON-RPC de MCP en stdout.
- **Seguridad de tipos.** Los casts internos `as any` fueron reemplazados por interfaces tipadas y `SqlParams` en todo el código base.
- **Cobertura de pruebas.** Nuevas suites de pruebas para los módulos de embedding, transporte HTTP, métricas, logger, salud y CLI.

**Nueva sección de configuración**:
```jsonc
{
  "resilience": {
    "circuit_breaker": {
      "failure_threshold": 5,       // fallos consecutivos para abrir
      "open_window_ms": 30000,      // ms antes de la sonda de half-open
      "half_open_probe_count": 1    // sondas para cerrar
    }
  }
}
```

**Configuración de embedding de Azure** (añade `embedding.azure`):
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

### 1.2 → 1.3 (Memoria Multi-Dispositivo y Resiliencia de Datos)

**No se requiere migración manual.** BHGBrain actualiza automáticamente al iniciar.

Lo que ocurre en el primer inicio después de la actualización:

- **SQLite**: Se añade una columna nullable `device_id` a la tabla `memories`. Las memorias existentes permanecen con `device_id = null` (pre-migración).
- **Qdrant**: Se crea un índice keyword `device_id` en cada colección (gestionado por `ensureCollection`).
- **Config**: Se resuelve un campo `device.id` (desde la configuración, variable de entorno o hostname) y se persiste en `config.json`.
- **Ruta de escritura**: Todas las nuevas memorias almacenan `content`, `summary` y `device_id` en el payload de Qdrant junto con el embedding vectorial.
- **Ruta de búsqueda**: Si una memoria existe en Qdrant pero no en el SQLite local, el resultado de búsqueda se construye desde el payload de Qdrant en lugar de ser descartado.

**Nueva herramienta**: `repair` — reconstruye el SQLite local desde Qdrant. Ejecútala en cualquier dispositivo que tenga una base de datos SQLite vacía o incompleta para recuperar memorias compartidas.

**Nueva sección de configuración**:
```jsonc
{
  "device": {
    "id": "my-workstation"  // opcional — auto-generado desde el hostname si se omite
  }
}
```

**Retrocompatible**: Las memorias pre-1.3 sin `device_id` o contenido en Qdrant continúan funcionando normalmente. Simplemente no pueden recuperarse vía la herramienta `repair`.

**Refinamientos post-1.3 (1.4.10)**: Una auditoría de la función multi-dispositivo encontró y corrigió una brecha de migración real más un par de desviaciones de contrato:

- El índice de payload de Qdrant `device_id` ahora se garantiza **incondicionalmente** en cada llamada a `ensureCollection`, no solo cuando se crea una colección por primera vez — las colecciones creadas antes de que esta función se lanzara ahora también se migran.
- `BHGBRAIN_DEVICE_ID` ahora **tiene prioridad** sobre un `device.id` persistido, siguiendo el contrato de "las variables de entorno ganan" usado en otros lugares. Cuando anula un valor persistido, el nuevo valor se vuelve a persistir.
- `config.json` se reescribe solo cuando el device id fue recién generado o cambiado por un override de entorno, no en cada arranque.
- La herramienta `repair` obtuvo un booleano `all_devices` explícito, mutuamente excluyente con `device_id`, como la ruta documentada de todos los dispositivos (el comportamiento implícito anterior de "omitir `device_id`" sigue funcionando sin cambios).

---

### 1.0 → 1.2 (Ciclo de Vida de Memoria por Niveles)

**No se requiere migración manual.** BHGBrain actualiza automáticamente las bases de datos existentes al inicio.

Lo que ocurre en el primer inicio después de la actualización:

- El esquema SQLite se migra en el sitio — se añaden nuevas columnas (`retention_tier`, `expires_at`, `decay_eligible`, `review_due`, `archived`, `vector_synced`) a la tabla `memories` con valores predeterminados seguros.
- A todas las memorias existentes se les asigna `retention_tier = T2` (retención estándar, TTL de 90 días por defecto).
- Las colecciones de Qdrant no cambian — no se requiere re-indexación.
- Los archivos `config.json` existentes son totalmente compatibles hacia adelante. Los nuevos campos de configuración (`retention.tier_ttl`, `retention.tier_budgets`, etc.) se aplican desde los predeterminados.

**Se recomienda hacer una copia de seguridad antes de actualizar** (por precaución):

```bash
bhgbrain backup create
```

La copia de seguridad se almacena en el directorio de datos (`%LOCALAPPDATA%\BHGBrain\` en Windows, `~/.bhgbrain/` en Linux/macOS).

---

## Notas de Comportamiento

### Semántica de Eliminación de Colecciones

`collections.delete` rechaza las colecciones no vacías por defecto — y aquí «no vacía» cuenta cada fila no archivada, incluidas las filas expiradas o `deletion_pending` a la espera de la limpieza de retención, que una eliminación sin `force` de otro modo borraría definitivamente antes de que la retención pudiera archivarlas. Usa `force: true` para anularlo. Una eliminación sin `force` también vuelve a comprobar después de eliminar la colección de Qdrant: las filas que llegaron durante ese paso se conservan (marcadas como no sincronizadas) y la eliminación se rechaza, exactamente como con una colección no vacía:

```json
{
  "action": "delete",
  "namespace": "global",
  "name": "general",
  "force": true
}
```

### Activación de Restauración de Copia de Seguridad

`backup.restore` recarga el estado SQLite en tiempo de ejecución antes de devolver el éxito. Las respuestas de restauración incluyen `metadata_activated: true` cuando los datos restaurados están inmediatamente activos. No es necesario reiniciar el servidor.

La restauración adquiere un bloqueo de seguridad (`beginRestoreOperation()`, además del archivo de bloqueo entre procesos `.restore.lock` y la propia comprobación de bloqueo de cada mutación — ver [Restauración desde una Copia de Seguridad](#restauración-desde-una-copia-de-seguridad)) que bloquea las escrituras concurrentes mientras el candidato se valida en una copia temporal, se intercambian los archivos de base de datos activo/candidato, y los vectores restaurados se comprueban contra Qdrant en busca de drift y excedente. Los vectores **no** se vacían y reincrustan incondicionalmente: solo se marcan para reincrustación las memorias cuyo checksum de contenido difiere de (o falta en) Qdrant, de modo que una restauración sin drift se completa sin llamar en absoluto al proveedor de embeddings. Si el modelo/dimensiones de embedding cambiaron desde que se tomó la copia de seguridad, la restauración recurre en su lugar a una reconstrucción completa; si el estado de Qdrant simplemente no se puede leer (una interrupción transitoria), reincrusta el corpus de forma conservadora sin borrar nada, y se reporta como su propia causa `inspection-failed` en lugar de etiquetarse erróneamente como un cambio de modelo.

Una vez que termina la comprobación de drift/excedente, se libera el bloqueo — la reincrustación del subconjunto con drift (si lo hay) se ejecuta en una tarea de fondo acotada (un timeout y un límite de lotes por pasada) en lugar de retener la llamada de restauración o bloquear otras escrituras durante ese tiempo. Reintenta automáticamente con backoff ante fallos transitorios; si nunca llega a ponerse al día del todo, `health://status` sigue reportando `vector_reconciliation.state: "pending"` (o `"reconciling"` mientras una pasada está en curso) en lugar de dejar la búsqueda semántica en blanco silenciosamente. El progreso se vuelca a disco por lotes, así que un fallo brusco durante la reconciliación pierde como máximo un lote de trabajo — al reiniciar se reanuda de forma segura desde el conjunto no sincronizado restante mediante un re-upsert idempotente. La eliminación del excedente exclusivo de vectores (puntos sin fila restaurada en SQLite) se ejecuta de forma síncrona como parte de la propia comprobación de drift/excedente, en lotes acotados; un lote cuya eliminación falla mantiene `vector_reconciliation` degradado con el recuento restante en lugar de reportarse falsamente como saludable sobre trabajo huérfano sin resolver.

### Fortalecimiento HTTP

- `/health/live` y `/health/ready` son intencionalmente sin autenticación para compatibilidad con sondas; la instantánea diagnóstica completa `/health` requiere la misma autenticación Bearer que cualquier otra ruta. Ver [Salud y Métricas](#salud-y-métricas).
- El límite de tasa se basa en la identidad de solicitud confiable (IP) e ignora `x-client-id` para su aplicación.
- El `client_id` de los logs de auditoría/solicitud también se deriva de la identidad de solicitud confiable (`req.ip`), nunca del encabezado `x-client-id` proporcionado por el llamante; ese encabezado solo se acepta como una pista de depuración no autoritativa y nunca se confía en él para el registro de auditoría.
- `memory://list` aplica límites de `limit` de `1..100`; los valores inválidos devuelven `INVALID_INPUT`.
- Toda ruta de error HTTP — un manejador de ruta que lanza o rechaza, un cuerpo de solicitud JSON mal formado, un `?uri=` mal formado en `GET /resource` — devuelve el sobre estructurado `{error:{code,message,retryable}}`. Ningún stack trace ni página de error HTML sale jamás del proceso, sin importar `NODE_ENV`; un middleware de error terminal de Express respalda cualquier cosa que una ruta no maneje por sí misma, y los errores inesperados se siguen registrando en el servidor (solo que no se reflejan en el cuerpo de la respuesta).
- Las respuestas deshabilitan el encabezado `X-Powered-By` y establecen `X-Content-Type-Options: nosniff`. Las respuestas se comprimen con gzip cuando el cliente envía `Accept-Encoding: gzip`, excepto `text/event-stream`, que nunca se almacena en búfer para compresión.
- `transport.http.keep_alive_timeout_ms` / `headers_timeout_ms` / `request_timeout_ms` (valores por defecto 65 s / 66 s / 300 s) reemplazan los valores por defecto de timeout de socket propios de Node, que son demasiado cortos para keep-alive detrás de un proxy inverso y demasiado permisivos frente a ataques slow-loris. `headers_timeout_ms` debe ser mayor que `keep_alive_timeout_ms` — la validación de configuración rechaza un valor que no cumpla esto. `request_timeout_ms` limita solo la recepción de una solicitud y el envío de la respuesta, por lo que no puede cortar una llamada a herramienta en curso en `POST /mcp`.

### Apagado Ordenado (Graceful Shutdown)

Ante `SIGINT`/`SIGTERM` (ambos transportes) — y, para stdio, cuando el cliente cierra su extremo de la tubería — el servidor:

1. Vacía inmediatamente cualquier estado SQLite sucio a disco.
2. Drena las conexiones activas: cierra los transportes de las solicitudes MCP en curso (HTTP) o el `Server`/transporte MCP (stdio).
3. Detiene los temporizadores programados de limpieza y destilación.
4. Cierra la conexión SQLite (aplica checkpoint al write-ahead log y vuelve a vaciar si algo quedó sucio durante el drenaje).
5. Termina con código de salida `0`.

Una segunda señal durante el apagado se ignora — la secuencia anterior se ejecuta como máximo una vez. Si el drenaje no ha terminado dentro de **10 segundos**, el servidor registra un evento `shutdown_timeout`, vacía SQLite de forma síncrona una vez más, y termina con código de salida `1` para que los orquestadores (Docker, systemd, Kubernetes) puedan distinguir un apagado forzado de uno limpio. Esto acota los apagados por `docker stop`/reinicio de contenedor a una ventana predecible en lugar de agotar el tiempo hasta un `SIGKILL`.

### Autenticación Fail-Closed

- Los enlaces HTTP no-loopback requieren un bearer token por defecto.
- Si `BHGBRAIN_TOKEN` no está configurado y el host es no-loopback, el servidor se niega a iniciar.
- Para permitir explícitamente el acceso externo sin autenticación, establece `security.allow_unauthenticated_http: true` en la configuración. Se registra una advertencia de alta visibilidad al inicio.

### Modo de Embedding Degradado

- Si las credenciales del proveedor de embeddings faltan al inicio, el servidor inicia en **modo degradado** en lugar de fallar.
- Las operaciones que dependen de embeddings (búsqueda semántica, ingesta de memorias) devuelven `EMBEDDING_UNAVAILABLE` en el momento de la solicitud.
- La búsqueda de texto completo y las lecturas de categorías siguen funcionando en modo degradado.
- Las sondas de salud informan el estado del embedding como `degraded` sin realizar llamadas reales a la API.
- Cuando hay un proveedor configurado, su sonda de salud de embeddings es una **solicitud única y acotada** (respetando `embedding.request_timeout_ms`), sin reintentos ni backoff, de forma consistente entre `openai` y `azure-foundry`. La sonda omite el circuit breaker e informa un valor booleano, reflejando el estado actual del proveedor rápidamente en lugar de bloquearse varios segundos durante una interrupción.

### Contratos de Respuesta MCP

- Las respuestas de llamadas a herramientas incluyen payloads JSON estructurados.
- Las respuestas de error establecen `isError: true` en el protocolo MCP para el enrutamiento del lado del cliente.
- Los recursos parametrizados (`memory://{id}`, `memory://inject/{hint}`, `category://{name}`, `collection://{name}`) se exponen como plantillas de recursos MCP vía `resources/templates/list`.

### Búsqueda y Paginación

- **Alcance de colección:** La búsqueda de texto completo e híbrida respeta el filtro `collection` proporcionado por el llamador tanto en los conjuntos de candidatos semánticos como léxicos.
- **Paginación estable:** `memory://list` usa cursores compuestos (`created_at|id`) para un orden determinista. Las filas que comparten la misma marca de tiempo no se omiten ni se duplican entre páginas.
- **Surfacing de dependencias:** La búsqueda semántica propaga los fallos de Qdrant como errores explícitos en lugar de devolver resultados vacíos silenciosamente.

### Observabilidad Operacional

- **Métricas acotadas:** Los valores del histograma usan un búfer circular acotado (últimas 1.000 muestras).
- **Semántica de métricas:** Las métricas de histograma emiten sufijos `_avg` y `_count`.
- **Escrituras atómicas:** Las escrituras de archivos de base de datos y copia de seguridad usan escritura-en-temporal-luego-renombrar para prevenir archivos parciales truncados en caso de fallo.
- **Volcado diferido:** Los metadatos de acceso en la ruta de lectura (recuentos de toque) usan agrupación asíncrona acotada (ventana de 5s) en lugar de volcados síncronos completos de base de datos por solicitud.
- **Consistencia entre almacenes:** Las actualizaciones de SQLite se revierten si la operación correspondiente de Qdrant falla.

### Historial de Revisiones T0

Cuando se actualiza una memoria T0 (fundacional), la versión anterior se captura automáticamente en la tabla `memory_revisions`. Esto proporciona un historial de auditoría de solo adición para cambios de conocimiento crítico. La revisión actual es siempre lo que Qdrant almacena; las revisiones anteriores solo son consultables vía texto completo.

### Compatibilidad del Modelo de Embedding

Las colecciones bloquean su modelo de embedding y dimensiones al momento de la creación. Si cambias `embedding.model` o `embedding.dimensions` en la configuración, las nuevas memorias en colecciones existentes serán rechazadas con un error `CONFLICT` hasta que crees una nueva colección. Esto previene mezclar espacios de embedding incompatibles en el mismo índice de Qdrant.

**Notas específicas por proveedor:**
- **OpenAI**: El campo `embedding.model` especifica el nombre del modelo de OpenAI (p. ej., `text-embedding-3-small`).
- **Azure Foundry**: El campo `embedding.model` especifica el nombre del despliegue de Azure. `embedding.dimensions` debe coincidir con las dimensiones de salida configuradas para ese despliegue.

Asegúrate de establecer `embedding.provider` en `"openai"` o `"azure-foundry"` según corresponda.

### Enrutamiento de Logs en stdio

En el modo de transporte stdio (`--stdio`), los logs estructurados de pino se escriben en **stderr** en lugar de stdout. Esto es innegociable para la corrección del protocolo MCP: el SDK de MCP usa stdout exclusivamente para el framing JSON-RPC. Cualquier salida que no sea JSON en stdout (como líneas de log) hará que los clientes MCP fallen el handshake de inicialización.

- En modo HTTP, los logs continúan escribiéndose en stdout normalmente.
- La función `createLogger()` acepta un stream `destination` opcional; `index.ts` pasa `process.stderr` cuando se detecta `isStdio`.
- Para capturar los logs del modo stdio en un archivo: `node dist/index.js --stdio 2>bhgbrain.log`

### Detección de Secretos

El pipeline de escritura rechaza cualquier contenido que coincida con patrones de claves API, credenciales de base de datos, claves privadas y formatos comunes de secretos. Esto es una red de seguridad — nunca uses BHGBrain como bóveda de secretos.

### La Promoción de Nivel No Alcanza T0

La promoción automática por recuento de accesos puede promover `T3 → T2` y `T2 → T1`, pero **nunca a T0**. La asignación de T0 requiere intención explícita: pasa `retention_tier: "T0"` en la llamada `remember`, o adjunta la memoria a una categoría. Esto asegura que las memorias fundacionales siempre sean designadas deliberadamente.
