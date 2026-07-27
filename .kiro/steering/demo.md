---
inclusion: manual
---

# Guion de la demo

Pantalla partida: el chat a la derecha, el catálogo a la izquierda. El efecto que
importa es que la grilla cambie sola cuando se confirma.

| # | Se escribe | Qué demuestra |
|---|---|---|
| 1 | ¿cuánto está la pechuga? | Hay base de datos real, no respuestas de memoria |
| 2 | subí la pechuga a 32 | Propone, no escribe. Aparece el diff con botones |
| 3 | *(tocar Aplicar)* | La card cambia y queda resaltada 3 s |
| 4 | el higado a 18 | Pregunta cuál de los dos en vez de adivinar |
| 5 | *(pegar la lista entera del día)* | El remate: 18 precios, descuentos y advertencias reales |
| 6 | historial de la pechuga | Justifica los precios versionados |

Cierre: el catálogo no lo administra un panel, lo administra una conversación. Nada se
escribe sin que una persona lo confirme, y el conocimiento del rubro es configuración,
no código.

## Lo que conviene decir de la lista del día

La lista real trae tres cosas que se ven bien en cámara: un salto de precio sospechoso
que el sistema marca sin bloquear, una nota de descuento ambigua ("alas", cuando hay
cuatro productos con alas) que pregunta en vez de elegir, y un descuento que la lista
apaga sin nombrarlo (Molida ya no está en la nota). Ese último es el tipo de detalle
que se pierde haciéndolo a mano.

## Seguridad, en 20 segundos

Escribirle al bot desde una cuenta que no está en `authorized_users`: silencio total.
No responde "no autorizado" a propósito, porque eso confirmaría que el bot existe y que
alguien lo administra.

## Si algo se cae en vivo

- `MOCK_LLM=1` deja el producto funcionando sin modelo: la lista se lee con el parser
  determinístico y el flujo de confirmación sigue siendo real.
- El chat web no necesita Telegram, y el catálogo público no necesita el chat.
- Tener el video grabado la noche anterior.
