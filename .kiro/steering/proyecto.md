# Convenciones del proyecto

Catálogo conversacional: backoffice que se administra hablando por chat, con
confirmación humana antes de cada escritura.

## Regla que no se negocia

**Las reglas de dinero van en el servicio, no en el prompt.** Todo lo que decida
precios, niveles, altas o bajas se valida en TypeScript contra la base. El prompt
sirve para tono, alcance y cómo conversar.

Esto salió de tres bugs reales: el modelo eligió un nivel de precio que el producto
no usaba (creó un precio paralelo en vez de actualizar), inventó por qué faltaban
ítems en un diff, y contestó preguntas fuera de dominio. Los dos primeros se
arreglaron moviendo la regla al servicio; el tercero sí era del prompt.

## Escrituras

- El agente **nunca** escribe. Las tools de escritura crean una fila en
  `pending_changes` con el diff; aplicarla es un acto humano.
- Los precios no se hacen `UPDATE`: se cierra el vigente (`valid_to = now()`) y se
  inserta el nuevo. Un índice único parcial garantiza uno solo vigente por
  `(producto, tier)`.
- Toda escritura deja fila en `audit_log`.
- `applyPending` reclama el pending con `update ... where status = 'pending' returning`
  dentro de la transacción: así dos taps simultáneos no pueden aplicar dos veces.

## Stack y estilo

- Node 22 ejecuta TypeScript nativo: **sin build step**. Eso obliga a
  `erasableSyntaxOnly`, o sea nada de `enum`, `namespace` ni parameter properties.
- Postgres con `pg` y **SQL parametrizado siempre**. Sin ORM: el esquema es la parte
  interesante y un ORM lo duplicaría.
- El front es un HTML con Tailwind por CDN, sin build.
- Comentarios en el código: explican **por qué**, no qué. Si una línea existe para
  evitar un bug concreto, se dice cuál.
- Todo el texto de cara al usuario, en español rioplatense.

## El rubro es dato

`businesses.tiers` y `businesses.rules` describen la jerga y las reglas del negocio,
y el system prompt se arma en runtime desde esas filas más el catálogo. Dar de alta
otro comercio es un `INSERT`, no un release. No hardcodear nada de la polleria.

## Modelo

`src/agent/llm.ts` es el único lugar que sabe de dónde sale el modelo. `LLM_PROVIDER`
elige entre Bedrock y la API de Anthropic. En Bedrock los modelos se invocan por
perfil de inferencia (prefijo `us.`); no admiten invocación directa.

El JSON estructurado se pide con una **tool forzada**, no con structured outputs, para
que funcione igual en los dos endpoints de Bedrock y en la API directa.

`MOCK_LLM=1` apaga el modelo sin apagar el producto: la base y la confirmación siguen
siendo reales. Es la red de contención para demostrarlo sin internet.
