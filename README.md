# Catálogo conversacional

**Demo en vivo:** https://ca-189c64823bd54d6e95df58c7efd9be4d.ecs.us-east-1.on.aws

El chat de la derecha funciona sin instalar nada. Cada visitante recibe una **copia
desechable** del catálogo, así puede cambiar precios de verdad sin tocar el catálogo
del comercio: ese solo se administra por Telegram, detrás de una allowlist.

Backoffice de catálogo que se administra hablando. El dueño manda la lista de
precios como la manda hoy, en texto libre, el agente la interpreta, muestra el diff
y recién al confirmar escribe en Postgres. El catálogo web se actualiza en vivo.

Dos ideas sostienen el proyecto:

- **Nada se escribe sin que una persona lo confirme.** El modelo no tiene ninguna
  herramienta que escriba directo: solo puede proponer cambios.
- **El conocimiento del rubro es configuración, no código.** Jerga, niveles de
  precio y reglas del negocio viven en la base. Dar de alta una ferretería es un
  `INSERT`, no un release.

## Probarlo

Requiere Node 22.18+, pnpm, docker o podman, y credenciales de AWS con acceso a
Bedrock (o una API key de Anthropic).

```bash
cp .env.example .env    # y completar el proveedor del modelo
pnpm install
make up                 # Postgres + migraciones + seed
pnpm llm:check          # verifica que el modelo responda
pnpm dev                # http://localhost:3000
```

El chat de la derecha ya funciona sin Telegram. Probá con "¿cuánto está la
pechuga?", después "subí la pechuga a 32", y mirá la grilla de la izquierda cuando
toques Aplicar.

Para el bot: token de @BotFather en `TELEGRAM_BOT_TOKEN`, tu id numérico
(@userinfobot) en `TELEGRAM_ADMIN_IDS`, y `pnpm bot` en otra terminal.

| Comando | Qué hace |
|---|---|
| `make up` | levanta Postgres, migra y siembra |
| `make reset` | rehace migraciones y seed sobre la base viva |
| `make clean` | borra el contenedor y todos los datos |
| `pnpm dev` | API + front con recarga automática |
| `pnpm bot` | bot de Telegram (long-polling) |
| `pnpm start` | API + bot en un proceso, como en el deploy |
| `pnpm llm:check` | una llamada mínima al modelo, con diagnóstico |
| `pnpm typecheck` | `tsc --noEmit` |

## El modelo

`LLM_PROVIDER` elige de dónde sale, sin tocar código:

- **`bedrock`** (default): el modelo corre dentro de la cuenta de AWS y se paga con
  el billing de AWS. Credenciales por la cadena estándar: variables de entorno,
  `AWS_PROFILE`, o el rol de la task en App Runner.
- **`anthropic`**: `api.anthropic.com` con `ANTHROPIC_API_KEY`.

En Bedrock los modelos se invocan por **perfil de inferencia** (el prefijo `us.`);
no admiten invocación directa. Para ver qué tiene habilitado una cuenta:

```bash
aws bedrock list-foundation-models --by-provider Anthropic --region us-east-1
```

La primera vez, los modelos de Anthropic piden un formulario de caso de uso, una
sola vez por cuenta (`aws bedrock put-use-case-for-model-access`), y tarda hasta
15 minutos en habilitarse.

`MOCK_LLM=1` apaga el modelo sin apagar el producto: la importación de listas cae a
una lectura básica determinística, y la base y el flujo de confirmación siguen
siendo reales. Es la red de contención para demostrarlo sin internet.

## Cómo funciona

```
Telegram ──┐                                 ┌── Postgres
           ├─→ Agente (tool calling) ─→ Servicio de catálogo ─→ pending_changes
Chat web ──┘        │                                  │
                    │                          confirmación humana
                    └─ tools de lectura              ↓
                                              precios versionados + audit_log
```

Las tools de lectura se ejecutan directo. Las de escritura **nunca escriben**:
dejan una fila en `pending_changes` con el diff, y aplicarla es un acto humano
(botón en Telegram o en la web). Esa asimetría vive en el servicio, no en el
prompt, así que no depende de que el modelo se porte bien.

Tres barreras contra una alucinación: validación en el servicio (precio > 0, dos
decimales, salto mayor al 40% que avisa), cruce contra el catálogo real traído de
la base (un SKU inventado se descarta), y la confirmación.

## API

| Endpoint | Descripción |
|---|---|
| `GET /api/health` | ping a la base |
| `GET /api/products` | catálogo con precios vigentes |
| `GET /api/products?q=higado` | búsqueda difusa (encuentra "Hígado") |
| `GET /api/products/:id/history` | historial de precios |
| `POST /api/demo/session` | crea una copia desechable del catálogo |
| `POST /api/chat` | un turno de conversación, acotado a esa copia |
| `POST /api/changes/:id/apply` | confirma un cambio propuesto |
| `POST /api/changes/:id/cancel` | lo descarta |

## Seguridad

Un backoffice conversacional es escritura a la base desde un canal público, así que:

- **Allowlist en `authorized_users`.** Un `user_id` que no está en la tabla se
  ignora en silencio: responder "no autorizado" le confirmaría a un desconocido que
  el bot existe y que alguien lo maneja.
- **El chat público es un sandbox.** Cada visitante recibe una copia del catálogo
  (`demo-*`) con TTL, y una sesión web solo puede escribir en copias. El catálogo
  real es de lectura por HTTP y solo se administra por Telegram. El `business_id`
  se deriva del token de sesión, nunca del request.
- **Cupos** por sesión y por IP en el chat de demo, y `DEMO_CHAT=0` para apagarlo.
- **SQL siempre parametrizado.** El texto de la lista nunca llega a un string de SQL.
- **`audit_log` en cada escritura**: quién, qué, desde dónde, cuándo.
- **Secretos por `.env`**, nunca en el repo.

## Decisiones

- **Los precios no se actualizan, se versionan.** Cada cambio cierra el vigente
  (`valid_to`) e inserta uno nuevo; un índice único parcial garantiza un solo precio
  vigente por producto y nivel. El historial sale gratis y la auditoría es real.
- **Long-polling en el bot, no webhook.** El webhook exige URL pública y HTTPS, o un
  túnel en desarrollo: un punto más de falla en la demo. Es el camino de producción
  y es un cambio de diez líneas, no de arquitectura.
- **Un proceso, no Lambda.** El long-polling necesita estar vivo, y el historial de
  conversación es estado en memoria. En Lambda habría que mover ese estado a la base
  sin ganar nada para la demo.
- **SQL parametrizado, sin ORM.** El esquema es la parte interesante del proyecto; un
  ORM lo duplicaría en TypeScript sin agregar nada.
- **TypeScript sin build step.** Node 22 ejecuta `.ts` nativo. Lo que corre en
  producción es exactamente lo que se lee en el repo.
- **El front no tiene build.** Una página con Tailwind por CDN: menos piezas que
  puedan fallar en la demo.
- **El JSON estructurado se pide con una tool forzada**, no con structured outputs:
  funciona igual en los dos endpoints de Bedrock y en la API directa, así que cambiar
  de proveedor no toca el parser.

## Estado

- [x] Esquema con precios versionados, descuentos por volumen, auditoría y
      configuración por negocio
- [x] `GET /api/products` con búsqueda difusa e insensible a acentos
- [x] Front tipo catálogo, polling de 2 s, resalta lo que cambió
- [x] Agente con tool calling: consultar, cambiar precio, alta, baja, renombrar,
      historial, importar una lista entera
- [x] Confirmación humana con `pending_changes`, aplicación transaccional e
      idempotente, y `audit_log`
- [x] Bot de Telegram con allowlist y botones inline
- [x] Chat web público sobre un sandbox por visitante
- [ ] Deploy
- [ ] Segundo negocio (ferretería) para probar la replicabilidad

## Documentación

- [`docs/diseno-y-analisis.md`](./docs/diseno-y-analisis.md) — diseño completo: esquema
  de datos, contrato de las tools, UX del chat, y el análisis de la lista de precios
  real que originó varias decisiones (por qué los tres niveles se guardan explícitos,
  por qué el descuento tiene umbral, qué cambios implica una lista sin nombrarlos).
- [`.kiro/steering/`](./.kiro/steering) — convenciones que sigue el agente al trabajar
  en este repo, el runbook del deploy y el guion de la demo.
