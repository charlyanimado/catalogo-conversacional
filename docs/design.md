# Diseño y análisis

**En una frase:** el dueño de un comercio administra su catálogo hablando — precios,
productos nuevos, altas y bajas — y el catálogo web se actualiza en vivo, con el
cambio a la vista y confirmación humana antes de cada escritura.

Este documento es el diseño escrito **antes** de construir: esquema de datos, contrato
de las tools, UX del chat, y el análisis de una lista de precios real que originó varias
decisiones. Se conserva tal cual porque muestra el razonamiento, no solo el resultado.

Tres cosas cambiaron al implementarlo, y vale saberlo al leerlo:

- **El modelo corre en Bedrock**, dentro de la cuenta de AWS, invocado por perfil de
  inferencia. Acá se planteaba como alternativa; terminó siendo el camino principal.
- **El deploy es ECS Express Mode con Aurora Serverless v2**, no App Runner: App Runner
  se discontinuó en abril de 2026 y no acepta cuentas nuevas.
- **El JSON estructurado se pide con una tool forzada**, no con structured outputs, para
  que el parser funcione igual en cualquiera de los dos endpoints de Bedrock.

Lo que está implementado y cómo levantarlo: [`../README.md`](../README.md).

---

## 1. Recorrido de la demo (~90 s)

Pantalla partida: el chat a la izquierda, catálogo web a la derecha. El orden no es
casual: cada paso responde una objeción distinta.

| # | Se escribe en el chat | Qué pasa en pantalla |
|---|---|---|
| 1 | "¿cuánto está la pechuga?" | Responde leyendo de Postgres. Establece que hay DB real. |
| 2 | "subí la pechuga a 32" | Aparece el **diff** con botones. Se toca Aplicar → la card del catálogo cambia sola. |
| 3 | "agregá Chorizo parrillero a 45 el kilo" | Producto nuevo aparece en la grilla sin recargar. |
| 4 | *(se pega la lista de precios entera, 25 líneas)* | Diff masivo: 18 cambios, 2 sin match, 1 anomalía. Aplicar → toda la grilla se actualiza. |
| 5 | "mostrame el historial de la pechuga" | Historial de precios con fecha y autor. |

El paso 4 es el remate: es el trabajo tedioso real resuelto de un tirón. El paso 5
justifica la decisión de irse a SQL.

> **No implementado:** el plan original incluía un sexto paso, cargar un segundo negocio
> de otro rubro (una ferretería) para demostrar la replicabilidad en vivo. Quedó afuera
> por tiempo. La infraestructura para eso sí está: los niveles de precio, la jerga y las
> reglas viven en la tabla `businesses` y el prompt se arma en runtime desde ahí, así que
> dar de alta otro rubro es un `INSERT` (ver Anexo C). Pero mientras no exista ese seed,
> es una afirmación de diseño, no una demostración.

**Cierre verbal:** "el catálogo no lo administra un panel, lo administra una
conversación. Nada se escribe sin que una persona lo confirme, y el conocimiento del
rubro es configuración, no código."

---

## 2. Arquitectura

```
Telegram ──┐
           ├─→ Bot (long-polling)
           │      ├─ authz: allowlist de telegram_user_id
           │      ├─ Agente (claude-opus-5) + tool calling
           │      └─ tools ──→ Servicio de catálogo ──→ Postgres
           │                        │
Front web ─┴────── GET /api/products (polling 2 s) ──────┘
```

Un solo proceso Node (bot + API HTTP) + Postgres + front estático. Sin VPC, sin
colas, sin túneles. Todo lo que se puede levantar con un comando.

**Long-polling y no webhook:** el webhook exige URL pública (ngrok en desarrollo,
un punto más de falla en la demo). `getUpdates` funciona detrás de cualquier NAT.
El webhook queda documentado como el camino de producción, no implementado.

---

## 3. Stack y por qué

| Pieza | Elección | Motivo |
|---|---|---|
| DB | **Postgres 16 en contenedor** para desarrollo | `make up` y cualquiera lo reproduce en un comando. El Makefile detecta docker o podman. En producción es Aurora Serverless v2: mismo esquema, cambia `DATABASE_URL`. |
| Acceso a datos | **`pg` + SQL parametrizado** | El esquema ya está escrito a mano y es la parte interesante del proyecto; un ORM lo duplicaría en TS sin agregar nada. Migraciones = archivos `.sql` versionados. |
| Runtime | **Node 22 + TypeScript nativo** | Node 22.18+ ejecuta `.ts` borrando tipos: sin tsx, sin esbuild, sin build step. Una dependencia menos que puede fallar. Obliga a `erasableSyntaxOnly` (nada de enum ni namespace). |
| API | Fastify | Liviano, sirve el JSON del catálogo y el estático del front. |
| Bot | `node-telegram-bot-api` (polling) | Botones inline sin ceremonia. |
| LLM | Claude (`claude-opus-5`) con tool calling | El POC ya usa el SDK; el parser de listas se recicla como una tool. |
| Front | **HTML + Tailwind CDN, sin build** | Una sola página read-only con polling. Cero build step = cero cosas que se rompen en el escenario. Si hace falta crecer, migrar a Vite después es barato. |

**Si el reto exige AWS:** mismo esquema y mismo código, cambiando el driver a
**Aurora Serverless v2 + RDS Data API** (HTTPS + IAM, sin VPC ni pool de
conexiones) y el bot a Lambda + webhook. Es un cambio de adaptador, no de diseño
— vale la pena decirlo en la presentación. **RDS clásico se descarta**: VPC,
NAT gateway, Lambda-en-VPC y 10-15 min por deploy no caben en una hackathon.

---

## 4. Esquema SQL

```sql
-- migrations/0001_init.sql

-- El conocimiento del rubro es DATO, no código. Ver Anexo C.
create table businesses (
  id          bigserial primary key,
  slug        text unique not null,
  name        text not null,
  currency    text not null default 'BOB',
  locale      text not null default 'es-BO',
  -- [{"code":"cm","label":"c/m","aliases":["Menor","con menudo"]}]
  tiers       jsonb not null default '[{"code":"retail","label":"Precio"}]',
  -- reglas del negocio en lenguaje natural, se inyectan al prompt
  rules       jsonb not null default '[]',
  updated_at  timestamptz not null default now()
);

create table products (
  id          bigserial primary key,
  business_id bigint not null references businesses(id) on delete cascade,
  sku         text not null,
  name        text not null,
  category    text not null default 'general',
  unit        text not null default 'kg',
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (business_id, sku)
);
create index on products (business_id, active, sort_order);
-- Búsqueda difusa e insensible a acentos: "higado" encuentra "Hígado".
-- pg_trgm + un wrapper IMMUTABLE de unaccent (unaccent() sola no es indexable).
create index on products using gin (fold(name) gin_trgm_ops);

-- Precios con vigencia: el historial sale gratis.
create table prices (
  id          bigserial primary key,
  product_id  bigint not null references products(id) on delete cascade,
  tier        text not null default 'retail',   -- retail | wholesale | box
  amount      numeric(12,2) not null check (amount >= 0),
  valid_from  timestamptz not null default now(),
  valid_to    timestamptz                       -- null = vigente
);
-- un solo precio vigente por (producto, tier)
create unique index prices_current_uq on prices (product_id, tier)
  where valid_to is null;

-- Descuento por volumen: la lista real dice "a partir de 10 kg menos 1 Bs".
-- El umbral es dato, no constante hardcodeada.
create table volume_discounts (
  product_id       bigint primary key references products(id) on delete cascade,
  min_qty          numeric(10,2) not null,      -- 10 (kg)
  discount_amount  numeric(12,2) not null,      -- 1.00 (Bs menos)
  updated_at       timestamptz not null default now()
);

-- Cambios propuestos por el bot, esperando confirmación.
-- El callback_data de Telegram es chico: el botón referencia este id.
create table pending_changes (
  id          uuid primary key default gen_random_uuid(),
  source      text not null,                    -- telegram
  actor       text not null,                    -- telegram user_id
  intent      text not null,                    -- update_price | create_product | import_list | ...
  diff_json   jsonb not null,                   -- lo que se va a aplicar
  status      text not null default 'pending',  -- pending | applied | cancelled | expired
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null default now() + interval '15 minutes'
);

create table audit_log (
  id          bigserial primary key,
  product_id  bigint references products(id) on delete set null,
  field       text not null,
  old_value   text,
  new_value   text,
  actor       text not null,
  source      text not null,
  at          timestamptz not null default now()
);

-- Quién puede escribir. Sin fila acá, el bot ignora el mensaje.
create table authorized_users (
  telegram_user_id  bigint primary key,
  label             text not null,
  role              text not null default 'editor',  -- editor | viewer
  created_at        timestamptz not null default now()
);
```

Notas de diseño:

- **Precio nunca se hace `UPDATE`.** Se cierra el vigente (`valid_to = now()`) y se
  inserta el nuevo. El índice único parcial garantiza un solo vigente por tier.
- `tier` reemplaza las "variants" del plan viejo de forma genérica: sirve para
  cualquier comercio, no solo la polleria. Para el pollo son dos productos de tres
  tiers cada uno — `Pollo` y `Pollo caja cerrada`, con `cm` / `sm` / `esp`.
- **Los tres precios del pollo se guardan explícitos, no se derivan.** La regla
  "s/m = c/m + 1, Esp = c/m + 2" pasa a ser una *validación* que dispara advertencia
  cuando no se cumple, no una fórmula de escritura. Motivo en el Anexo B: en la
  lista real del 26/JUL el Esp de mayor rompe la regla.
- `pending_changes.expires_at` evita que un diff viejo se aplique sobre datos que
  ya cambiaron.

**Seed** (`seed.sql`): los 26 productos del catálogo del POC con precios plausibles.
Sirve como dataset del demo y hace el repo autocontenido.

---

## 5. Tools del agente

El LLM no escribe SQL ni toca la DB. Llama estas funciones; el servicio valida,
computa el diff y decide qué requiere confirmación.

```ts
// Lectura: se ejecutan directo, sin confirmación.
buscar_productos(query: string, incluir_inactivos?: boolean)
  → { id, sku, name, unit, active, prices: { tier, amount }[] }[]

historial_precios(product_id: number, tier?: string, limite?: number)
  → { amount, valid_from, valid_to, actor }[]

// Escritura: SIEMPRE devuelven un pending_change_id + diff para confirmar.
actualizar_precio(product_id: number, tier: string, nuevo_precio: number)
crear_producto(name: string, precio: number, unit?: string, category?: string, sku?: string)
cambiar_estado(product_id: number, active: boolean)
renombrar_producto(product_id: number, nuevo_nombre: string)

importar_lista(texto_crudo: string)
  // Recicla el prompt de parse-list.poc.ts: mapea nombres libres → productos
  // exactos del catálogo (traído de la DB), marca precio fijo, y reporta
  // unmatched + notes. Devuelve un diff masivo en un solo pending_change.
```

Contrato de las tools de escritura:

```ts
type WriteResult = {
  pending_change_id: string;
  resumen: string;                  // "3 precios cambian, 1 producto nuevo"
  cambios: { producto: string; campo: string; de: string; a: string }[];
  sin_match: string[];              // ítems que no se pudieron mapear
  advertencias: string[];           // saltos de precio sospechosos, duplicados
};
```

**Validaciones que hace el servicio, no el LLM** (barrera anti-alucinación):

- Precio > 0 y con como máximo 2 decimales.
- Variación > 40 % respecto al vigente → entra en `advertencias`, no bloquea.
- SKU duplicado o nombre casi idéntico a uno existente → advertencia.
- `product_id` inexistente → error de tool, el agente reintenta con `buscar_productos`.
- Nada se aplica sin `pending_change_id` confirmado. El LLM **no tiene** una tool
  que escriba directo.

---

## 6. Flujo de confirmación

1. El agente llama una tool de escritura → fila en `pending_changes` (status `pending`).
2. El bot manda el resumen del diff + botones inline
   `[✅ Aplicar] [❌ Cancelar]`, con `callback_data = "apply:<uuid>"`.
3. Tap en Aplicar:
   - Se revalida que el pending no esté expirado ni ya aplicado (idempotencia).
   - Transacción: cerrar precios vigentes, insertar nuevos, escribir `audit_log`,
     marcar el pending como `applied`.
   - Se edita el mensaje original: "✅ 18 cambios aplicados" (botones desaparecen,
     no se puede doble-aplicar).
4. Tap en Cancelar → status `cancelled`, mensaje editado.
5. El front, en su siguiente poll (≤2 s), muestra el catálogo nuevo.

---

## 7. Front catálogo

Una sola pantalla, read-only:

- Grilla de cards: nombre, precio por tier, unidad, badge de inactivo.
- Buscador + filtro por categoría (cliente, sin backend extra).
- **Highlight de 3 s** en las cards que cambiaron entre polls. Esto es lo que hace
  visible el efecto del chat en la demo — sin esto el momento se pierde.
- Barrita "última actualización: hace 4 s".

`GET /api/products` devuelve productos con sus precios vigentes. Un endpoint.

---

## 8. Estructura del repo

```
.
├─ docker-compose.yml          # solo la DB; la app corre en el host
├─ Makefile                    # make up / reset / dev  (detecta docker o podman)
├─ .env.example
├─ db/
│  ├─ migrations/0001_init.sql
│  └─ seed.sql                 # polleria con la lista del 25/JUL
├─ src/
│  ├─ db/            client.ts (pool + tx), setup.ts (migra + siembra)
│  ├─ domain/        products.ts, prices.ts, diff.ts, pending.ts, audit.ts
│  ├─ agent/         tools.ts, system-prompt.ts, run.ts, import-list.ts
│  ├─ bot/           index.ts (polling), auth.ts, render.ts (formato de diffs)
│  └─ api/           server.ts
├─ web/index.html              # catálogo, sin build step
└─ README.md                   # levantarlo en 4 comandos
```

Las migraciones se aplican desde `src/db/setup.ts` con el cliente de Postgres, no
con `docker-entrypoint-initdb.d`: así el mismo comando sirve para Postgres local,
Neon o Aurora, y `make reset` rehace la DB sin recrear el contenedor.

```bash
git clone … && cd …
cp .env.example .env          # ANTHROPIC_API_KEY + TELEGRAM_BOT_TOKEN
pnpm install
make up                       # Postgres + migraciones + seed
pnpm dev                      # API + front en :3000
```

Esos 4 comandos **son** el entregable de "replicable". Vale la pena que el README
abra con ellos.

---

## 9. Orden de construcción (priorizado por valor de demo)

**Fase 1 — el esqueleto que ya se puede mostrar (~6 h)**
1. `docker-compose` + migración + seed. Verificar con una query.
2. `domain/products.ts`: listar y buscar. `GET /api/products`.
3. Front: grilla leyendo del endpoint. *Acá ya hay algo visible.*

**Fase 2 — el corazón (~8 h)**
4. `domain/prices.ts` + `diff.ts` + `applyDiff` transaccional + `audit_log`.
5. Bot con polling + allowlist. Responde "pong" a los autorizados.
6. Agente con 2 tools: `buscar_productos` y `actualizar_precio`.
7. Botones inline + `pending_changes` + aplicar. **Fin de fase = demo mínima viva.**

**Fase 3 — el remate (~6 h)**
8. `importar_lista` (portar el prompt del POC, catálogo traído de la DB).
9. `crear_producto`, `cambiar_estado`, `historial_precios`.
10. Highlight de cambios en el front.

**Fase 4 — presentación (~4 h)**
11. README + diagrama.
12. Modo mock (ver más abajo) y video de respaldo.
13. Ensayar el guion de 90 s. Dos veces.

Si el tiempo se acorta, se corta desde el punto 9 hacia abajo. Los puntos 1-8 son
el mínimo que sostiene el pitch.

---

## 10. Seguridad

Un backoffice conversacional es, literalmente, escritura a la DB desde un canal
público. Conviene tenerlo resuelto y poder decirlo:

- **Allowlist en `authorized_users`.** Cualquier `user_id` fuera de la tabla se
  ignora en silencio (no "no autorizado" — eso confirma que el bot existe).
- **Ningún path de escritura sin confirmación humana.** El LLM no tiene tool que
  escriba directo; solo puede proponer.
- **Secretos por `.env`**, nunca en el repo. `.env.example` con placeholders.
- **`audit_log` en cada escritura**: quién, qué, desde dónde, cuándo.
- **Inputs del LLM parametrizados.** El texto de la lista no llega nunca a un string
  de SQL.

> **Corrección sobre lo implementado.** Acá se afirmaba que la API HTTP era solo de
> lectura. Dejó de ser cierto: para que cualquiera pueda probar el producto sin estar en
> la allowlist, se agregaron `POST /api/chat` y los endpoints de confirmar y cancelar.
> El aislamiento se resolvió de otra forma: cada visitante recibe una **copia desechable**
> del catálogo (`demo-*`, con TTL) y una sesión web solo puede escribir en copias, nunca
> en el catálogo real. El negocio se deriva del token de sesión, jamás del request. Hay
> además cupos por sesión y por IP, y `DEMO_CHAT=0` apaga todo el canal.

---

## 11. Riesgos y mitigaciones

| Riesgo | Mitigación |
|---|---|
| Wifi caído / modelo lento | `MOCK_LLM=1`. Implementado distinto a lo planeado: en vez de respuestas cacheadas, la importación de listas cae a un parser determinístico que matchea por nombre sin acentos. La base y el flujo de confirmación siguen siendo reales. |
| Telegram inaccesible | El chat web corre el mismo agente sobre el mismo servicio. Reemplazó a la CLI que figuraba acá. |
| Todo falla | Video de 90 s grabado la noche anterior. |
| El LLM inventa un producto o un precio | Validaciones del servicio + `sin_match`/`advertencias` + confirmación humana. Tres capas. |
| Se toca Aplicar dos veces | `status` chequeado en la transacción; el mensaje se edita y los botones se quitan. |
| El seed no representa nada creíble | Usar los 26 productos reales del POC. Datos reales se notan. |

---

## 12. Qué quedó afuera a propósito

Vale enumerarlo en la presentación: muestra criterio, no olvido.

- Webhook + Lambda (el long-polling alcanza para demostrar; el webhook es plomería).
- Multi-tenant / login en el front.
- Stock e inventario (el esquema lo admite, no entra en el tiempo).
- Voz. Telegram manda audio y Whisper transcribe: es la extensión obvia y queda
  bien como "próximo paso" al cierre.

---

## 13. Preguntas que estaban abiertas, y cómo se resolvieron

1. **¿Cuánto tiempo?** Un desarrollador, poco más de un día efectivo. Se cortó el
   segundo negocio (Anexo C) y quedó todo lo demás.
2. **¿El reto exige nube?** Recomienda AWS sin obligarlo. Se fue a AWS completo: el
   modelo en Bedrock dentro de la cuenta, Aurora Serverless v2 y ECS Express Mode.
3. **¿Hace falta deploy público?** Sí, es entregable. Resuelto con ECS Express Mode en
   vez de App Runner, que se discontinuó en abril de 2026 y no acepta cuentas nuevas.

Referencia: `parse-list.poc.ts` (el prompt del parser original, reciclado en
`src/agent/import-list.ts`).

---

## Anexo A — UX del chat (lado del usuario)

Principio: **el usuario no aprende sintaxis.** No hay comandos con parámetros ni
formato obligatorio. Escribe como le escribiría a un empleado. Los únicos comandos
son de servicio (`/ayuda`, `/catalogo`, `/pendientes`).

Formato de los mensajes del bot: HTML de Telegram, con los diffs en bloque
monoespaciado para que los números queden alineados en columna.

### A.1 Consulta simple

```
Jefe · 09:12
¿cuánto está la pechuga?

Bot · 09:12
🔎 Pechuga · Bs 30,00/kg
   Mayor: Bs 29,00/kg
   Actualizado hace 3 días
```

### A.2 Cambio de un precio

Antes de responder, el bot manda `sendChatAction("typing")` y publica un mensaje
placeholder que después **edita en el mismo lugar**. Sin esto hay 4-8 s de silencio
mientras piensa el modelo, y en la demo se siente como que se colgó.

```
Jefe · 09:14
subí la pechuga a 32

Bot · 09:14
⏳ Un segundo…
```

Ese mensaje se convierte en:

```
Bot · 09:14
📝 1 cambio para confirmar

  Pechuga        30,00 → 32,00   (+6,7%)

┌────────────┬─────────────┐
│ ✅ Aplicar │ ❌ Cancelar │
└────────────┴─────────────┘
```

Al tocar Aplicar, el **mismo mensaje** se reescribe y los botones desaparecen
(no se puede doble-aplicar desde la UI):

```
Bot · 09:14
✅ Aplicado · 1 cambio

  Pechuga        30,00 → 32,00

  por Charly · 09:14
```

### A.3 Ambigüedad: pregunta, no adivina

```
Jefe · 09:20
el higado a 18

Bot · 09:20
🤔 Tengo dos parecidos, ¿cuál?

┌──────────────────────┐
│ Higado               │
├──────────────────────┤
│ Hígado con corazon   │
├──────────────────────┤
│ ❌ Ninguno           │
└──────────────────────┘
```

Cada botón lleva al diff normal de A.2. Un tap, sin reescribir el mensaje.

### A.4 La lista entera pegada (el momento fuerte de la demo)

```
Jefe · 09:31
LISTA MARTES
Pollo Menor 21.50
Mayor y Caja 20.80
Menudo 12
Pechuga 32
Filete 38 Precio Fijo
Alas 1ra 26
Pistolas 15
Patas 8
Molleja 14
…
Trozado x mayor menos 1 Bs solo: Pierna, Filete, Molida, Rabadilla

Bot · 09:31
⏳ Leyendo la lista…
```

Se convierte en:

```
Bot · 09:31
📋 Lista del martes · 18 cambios

  Pollo (c/m)     21,00 → 21,50
  Caja (c/m)      20,50 → 20,80
  Menudo          11,50 → 12,00
  Pechuga         30,00 → 32,00
  Filete          37,00 → 38,00
  Ala 1ra         25,00 → 26,00
  Pistolitas      14,50 → 15,00
  … 11 más

  ⚠️ Revisar
  • "Pollo 1ra" no está en el catálogo
  • Descarte salta 40% (9,00 → 12,60)
  • Filete marcado Precio Fijo pero está en la
    nota de mayor — dejo el descuento apagado

┌────────────┬──────────────┬─────────────┐
│ ✅ Aplicar │ 👀 Ver todo  │ ❌ Cancelar │
└────────────┴──────────────┴─────────────┘
```

Decisiones de diseño acá:

- **Se muestran 7 cambios y se colapsa el resto.** El límite de Telegram es
  4096 caracteres, y una pared de 18 líneas no se lee en el celular.
- **`👀 Ver todo`** manda el diff completo como mensaje aparte (o adjunta un .txt
  si no entra). Los botones del mensaje original siguen vivos.
- **Las advertencias van abajo y con ⚠️.** Es la parte que el humano tiene que
  leer de verdad; si se mezclan con los 18 cambios, se pierden.
- **Se aplica todo o nada.** Confirmación por ítem sería más flexible y mucho más
  lenta de usar; con el diff a la vista, el todo-o-nada alcanza. (Si sobra tiempo:
  botón `✂️ Excluir…` que abre la lista con checkboxes.)

### A.5 Historial

```
Jefe · 09:35
mostrame el historial de la pechuga

Bot · 09:35
📈 Pechuga · últimos 5 precios

  32,00   hoy 09:14      Charly
  30,00   23 jul         Charly
  29,50   19 jul         Charly
  31,00   12 jul         Charly
  29,00   05 jul         seed
```

### A.6 Producto nuevo

```
Jefe · 09:40
agregá Chorizo parrillero a 45 el kilo

Bot · 09:40
🆕 Producto nuevo para confirmar

  Chorizo parrillero
  Precio    Bs 45,00 / kg
  Categoría general
  SKU       chorizo-parrillero

┌────────────┬─────────────┐
│ ✅ Crear   │ ❌ Cancelar │
└────────────┴─────────────┘
```

### A.7 Casos de borde

**Usuario no autorizado** → silencio total. No se responde "no autorizado":
eso confirma que el bot existe y quién lo maneja.

**Pending expirado** (>15 min):

```
Bot · 10:02
⌛ Este cambio venció (más de 15 min).
   Los precios pudieron cambiar. Mandámelo de nuevo.
```

**Sin match ninguno:**

```
Jefe · 09:45
subile a la carne molida de cerdo

Bot · 09:45
No encontré nada parecido a "carne molida de cerdo".
Lo más cercano: Molida (vacuno). ¿Es ese?
```

**`/ayuda`** — la única pantalla que enseña qué se puede hacer:

```
Bot
Escribime normal, sin formato. Por ejemplo:

  • ¿cuánto está el pollo?
  • subí la pechuga a 32
  • agregá Chorizo parrillero a 45
  • saca las patas del catálogo
  • historial de la pechuga
  • …o pegá la lista entera del día

Todo cambio te lo muestro antes de guardarlo.

/catalogo — ver la web
/pendientes — cambios sin confirmar
```

### A.8 Reglas transversales del bot

1. **Nunca escribe sin confirmar.** Las lecturas responden directo; toda escritura
   pasa por botones.
2. **Nunca queda en silencio ante un autorizado.** Si algo falla, lo dice.
3. **Edita en lugar de acumular.** Placeholder → diff → resultado, siempre sobre el
   mismo mensaje. El chat queda legible y sin botones zombis.
4. **Confirma lo que quedó escrito**, no lo que se pidió. Si de 18 cambios entraron
   17, lo dice.
5. **Chat privado o grupo cerrado.** En grupo, además de la allowlist, el bot
   necesita privacy mode desactivado para leer mensajes sin mención.

---

## Anexo B — Pipeline de la lista real

Input real (WhatsApp, 26/JUL/26). Se transcribe completo porque es el **fixture
principal** de los tests:

```
*Cbba.26/JUL/26*
*CENTRAL CRUCE TAQUIÑA, AMERICA, PERÚ, CAP. USTARIZ, LORETO Y V. MÉXICO*
POLLO
X Menor 20.9 c/m 21.9 s/m 22.9 Esp
X mayor X caja 20.4 c/m 21.4 s/m 22.9 Esp. Pedidos
------------------------------------------------------------
Filete 31
Molida 35
Pechuga 25
Pierna entrepierna 29 *Precio fijo*
Pierna 28
Muslo de pierna 30
Alas 1ra 29
Muslo de alas 25
Pistolas 12
Menudo 10
Patas 9
Molleja 18
Hígado con corazón 14
Hígado 12
Hueso 10
Corazón 15
Cuello 7 *Precio fijo*
Rabadilla 10
Cuero 6
Quilla 18
Descarte 12
Ala 2da escogida 23
Ala 2da sin escoger 19
*Trozado x mayor a partir de 10 kg menos 1 Bs solo: Pierna, Filete, pechuga,
alas, rabadilla, el resto del trozado menudos no tiene rebaja es el mismo precio
por mayor o menor*
```

### B.1 El usuario NO sanitiza nada

Pedirle al jefe que normalice la lista antes de mandarla destruye la propuesta:
si tiene que reformatear, ya hizo el trabajo. **Mandar el texto crudo tal como lo
manda hoy es el producto.** La normalización es responsabilidad del sistema.

La versión "limpia" no es un input intermedio: es el **eco de vuelta**, lo que el
bot muestra para confirmar. Ver B.5.

### B.2 Pre-proceso determinístico (sin LLM, ~25 líneas)

No hace falta para que el modelo entienda — hace falta para que la salida sea
**estable y testeable**. Corre antes del prompt:

```ts
function sanitize(raw: string) {
  const lines = raw
    .replace(/\*+/g, " ")           // bold de WhatsApp
    .replace(/[-–—]{4,}/g, "\n")    // separadores
    .replace(/[ \t]+/g, " ")
    .split("\n").map(l => l.trim()).filter(Boolean);
  return lines.join("\n");
}

// Solo para comparar nombres, nunca para guardar:
const fold = (s: string) => s.normalize("NFD")
  .replace(/\p{Diacritic}/gu, "").toLowerCase().trim();

// "20.9" | "20,9" -> 20.9
const money = (s: string) => Number(s.replace(",", "."));
```

`fold` resuelve un problema real: la lista dice **Corazón** e **Hígado con corazón**,
el catálogo tiene **Corazon** e **Hígado con corazon**. Sin normalizar acentos el
match falla por un tilde.

### B.3 Mapeos de nombre que exige esta lista

| En la lista | En el catálogo |
|---|---|
| Alas 1ra | Ala 1ra |
| Pistolas | Pistolitas |
| Ala 2da escogida | Ala 2da |
| Corazón | Corazon |
| Hígado / Hígado con corazón | Higado / Hígado con corazon |
| X Menor | producto `Pollo`, tiers cm/sm/esp |
| X mayor X caja | producto `Pollo caja cerrada`, tiers cm/sm/esp |

### B.4 Hallazgos que cambian el plan

Analizando esta lista aparecieron cuatro cosas que el plan anterior no cubría:

**1. El Esp de mayor rompe la regla +2.** Menor: 20.9 / 21.9 / 22.9 (+1 / +2 ✓).
Mayor: 20.4 / 21.4 / **22.9** — con +2 debería ser 22.4. Las dos filas comparten el
mismo Esp, así que probablemente el Especial sea un precio plano y no un derivado.
Por eso los tres precios se guardan explícitos y el +1/+2 queda como validación que
emite advertencia. Derivar habría escrito 22.4 silenciosamente: un error de medio
boliviano por kilo que nadie ve.

**2. El descuento tiene umbral:** "a partir de **10 kg** menos 1 Bs". De ahí la tabla
`volume_discounts` con `min_qty`.

**3. "alas" en la nota es ambiguo.** Hay `Ala 1ra`, `Ala 2da`, `Ala 2da sin escoger`
y `Muslo de alas`. Va a advertencia con botones para desambiguar, no se adivina.

**4. La nota apaga descuentos, no solo los prende.** Dice "el resto del trozado
menudos no tiene rebaja". Hoy `Molida` y `Muslo de alas` tienen descuento en el
catálogo y **no** están en la lista de la nota → hay que apagarlos. Es un cambio que
la lista implica sin nombrar, y es justo el tipo de detalle que se pierde haciéndolo
a mano.

### B.5 Salida esperada del parser (fixture del test)

```jsonc
{
  "listDate": "2026-07-26",
  "branches": ["CENTRAL CRUCE TAQUIÑA","AMERICA","PERÚ",
               "CAP. USTARIZ","LORETO","V. MÉXICO"],
  "prices": [
    { "dbName": "Pollo",              "tier": "cm",  "amount": 20.9 },
    { "dbName": "Pollo",              "tier": "sm",  "amount": 21.9 },
    { "dbName": "Pollo",              "tier": "esp", "amount": 22.9 },
    { "dbName": "Pollo caja cerrada", "tier": "cm",  "amount": 20.4 },
    { "dbName": "Pollo caja cerrada", "tier": "sm",  "amount": 21.4 },
    { "dbName": "Pollo caja cerrada", "tier": "esp", "amount": 22.9 },
    { "dbName": "Filete",  "listName": "Filete", "amount": 31, "precioFijo": false },
    { "dbName": "Pierna entrepierna", "listName": "Pierna entrepierna",
      "amount": 29, "precioFijo": true }
    // … 21 más
  ],
  "volumeDiscount": {
    "minQty": 10,
    "amount": 1,
    "enable":  ["Pierna","Filete","Pechuga","Rabadilla"],
    "disable": ["Molida"],
    "ambiguous": [{ "listName": "alas",
                    "candidatos": ["Ala 1ra","Muslo de alas","Ala 2da"] }]
  },
  "unmatched": [],
  "warnings": [
    "Esp de mayor: 22.9, con la regla +2 sería 22.4. Igual al Esp de menor: ¿precio plano?",
    "\"alas\" en la nota de descuento: 3 candidatos, elegir",
    "Molida tenía descuento y no está en la nota → se apaga"
  ]
}
```

Total: **29 precios**, 1 descuento a apagar, 3 advertencias. Ese es el diff que se
renderiza en el chat (Anexo A.4), y la versión "normalizada" que el usuario imaginó
es exactamente ese render, generado desde este JSON.

### B.6 ¿Es mucho para la demo?

No. Es ~2-3 h, y la mayor parte ya está escrita: el prompt de `parse-list.poc.ts`
tiene casi todas estas reglas. Lo que cambia es que el catálogo se trae de Postgres
en vez de estar hardcodeado, y que los tiers son explícitos.

El riesgo no es que el LLM no pueda; es la **variabilidad** entre corridas. Se
controla así:

1. **3-4 listas reales como fixtures** en `test/fixtures/*.txt` con su JSON esperado.
2. **Test de snapshot** sobre los campos que importan (precios y mapeos), tolerante
   en `warnings` (el texto libre puede variar).
3. **`temperature: 0`** + structured outputs con zod: el schema ya garantiza la forma.
4. **Modo mock** con la respuesta de esta lista cacheada, para el escenario.

Y si en el escenario el modelo se manda una macana, el diff está a la vista y se
toca Cancelar. El paso de confirmación no es solo seguridad de producto: es la red
de contención de la demo.

---

## Anexo C — Generalización a otros rubros

### C.1 El planteo

Riesgo real: si las reglas de la polleria viven en el código, el proyecto es "un bot
para pollerías" y la replicabilidad se cae. Pero el encasillamiento está concentrado
en **un solo lugar**: el texto de reglas del prompt.

| Componente | ¿Específico del rubro? |
|---|---|
| Esquema SQL, tiers, descuentos, auditoría | No |
| Tools del agente, validaciones, diff, pending | No |
| Bot, botones, confirmación, front | No |
| Catálogo | No — sale de la DB |
| **Reglas de negocio y jerga del prompt** | **Sí** |

### C.2 La solución: el rubro es configuración, no código

`businesses.tiers` + `businesses.rules` describen el negocio, y el system prompt se
**arma en runtime** desde esas filas más el catálogo:

```ts
function buildSystemPrompt(biz: Business, catalog: Product[]) {
  return `Sos un asistente de backoffice para ${biz.name}.
Moneda: ${biz.currency}. Los precios se expresan en ${biz.currency}.

NIVELES DE PRECIO de este negocio:
${biz.tiers.map(t => `- ${t.code} ("${t.label}")${
    t.aliases?.length ? ` — también aparece como: ${t.aliases.join(", ")}` : ""}`).join("\n")}

CATÁLOGO (mapeá SOLO a estos nombres exactos):
${catalog.map(p => `- "${p.name}" (${p.unit}${p.hasDiscount ? ", con descuento" : ""})`).join("\n")}

REGLAS DEL NEGOCIO:
${biz.rules.map(r => `- ${r}`).join("\n")}

Ante cualquier ambigüedad real: unmatched/warnings. Nunca inventes precios.`;
}
```

Polleria:

```json
{
  "slug": "polleria-central",
  "tiers": [
    { "code": "cm",  "label": "c/m",  "aliases": ["con menudo", "Menor"] },
    { "code": "sm",  "label": "s/m",  "aliases": ["sin menudo"] },
    { "code": "esp", "label": "Esp.", "aliases": ["Especial", "Pedidos"] }
  ],
  "rules": [
    "\"X Menor\" es el producto Pollo; \"X mayor X caja\" es Pollo caja cerrada.",
    "s/m suele ser c/m + 1 y Esp c/m + 2, pero NO los derives: si la lista los trae, usá los de la lista y avisá si no cumplen la regla.",
    "\"Precio fijo\" junto a un producto significa que no lleva descuento por volumen.",
    "La nota final de trozado por mayor define quiénes SÍ tienen descuento; los que hoy lo tienen y no están en la nota, se apagan."
  ]
}
```

Ferretería, mismo código, cero deploy:

```json
{
  "slug": "ferreteria-san-jorge",
  "tiers": [
    { "code": "retail",    "label": "Unidad", "aliases": ["detalle", "menudeo"] },
    { "code": "wholesale", "label": "Mayor",  "aliases": ["x caja", "x bulto"] }
  ],
  "rules": [
    "Las unidades varían por producto: bolsa, barra, kilo, unidad, metro. Respetá la de la lista.",
    "El fierro se lista por diámetro y largo: \"fierro 8mm x 12m\" es un producto distinto de \"fierro 10mm x 12m\".",
    "\"+IVA\" junto a un precio significa que el precio no incluye impuesto; marcalo en notas, no lo recalcules.",
    "Los precios de cemento y fierro cambian por semana; el resto es estable."
  ]
}
```

Y una lista de ferretería entra igual de cruda:

```
LISTA 26/07
Cemento IP-30 bolsa 50kg 62
Fierro 8mm x 12m 48
Fierro 10mm x 12m 74
Clavo 2" kilo 14
Alambre de amarre kilo 13
Calamina 0.25 x 2m 85 +IVA
x bulto (10 bolsas cemento) 58 c/u
```

Nada de eso toca el código. Es un `insert` en `businesses` y las reglas escritas en
castellano por quien conoce el negocio.

### C.3 Lo que esto le hace al pitch

Cambia de "bot para pollerías" a:

> **Backoffice conversacional para cualquier comercio. El conocimiento del rubro se
> configura en lenguaje natural — dar de alta un negocio nuevo es una fila en la DB,
> no un release.**

Onboarding de un comercio nuevo: cargar catálogo, definir tiers, escribir 4-5 reglas.
Sin tocar código, sin deploy, sin desarrollador.

### C.4 Dos negocios en la misma demo (no implementado)

> Lo que sigue **no se construyó**. El comando `/negocio` no existe y no hay seed de
> ferretería. Lo que sí está: la tabla `businesses` con sus niveles y reglas, y el prompt
> armándose en runtime desde esa fila. Eso sostiene la afirmación de que agregar un rubro
> es configuración; lo de abajo era el paso que la habría *demostrado*.

```
Jefe · 09:50
/negocio ferreteria-san-jorge

Bot · 09:50
🔀 Ahora administrás Ferretería San Jorge (147 productos)
```

…y se pega la lista de ferretería. **Mismo bot, misma DB, mismo código, otro rubro,
con jerga y unidades completamente distintas.** El front cambia de catálogo en vivo.

Costo: ~3 h (tabla `businesses`, armado del prompt desde config, segundo seed con
~15 productos de ferretería y una lista de prueba). Y de paso elimina el `CATALOG`
hardcodeado, que había que sacar igual.

Encaja al final de la fase 3 del plan de construcción. Si el tiempo aprieta, el
mínimo defendible es tener la tabla `businesses` con la polleria como única fila y
el prompt ya armándose desde ahí: alcanza para mostrar el diseño y afirmar que
agregar un rubro es configuración. El segundo negocio es lo que lo *prueba*, así que
conviene pelearlo.

### C.5 Dónde NO generalizar

Sobre-abstraer es el otro riesgo, y en una hackathon mata.

- **No construir un motor de reglas.** Las reglas quedan como texto natural en el
  prompt: el LLM *es* el motor de reglas. Es la parte elegante y es lo que hace que
  esto sea viable en 3 días.
- **Las validaciones deterministas quedan genéricas** (precio > 0, salto de %,
  duplicados, unidad conocida). Nada de reglas por rubro en código.
- **Fuera de alcance, y conviene decirlo:** variantes por atributo (talle/color),
  impuestos y regímenes por país, stock e inventario, precios por sucursal (la lista
  real menciona 6, se capturan como metadato y nada más).
