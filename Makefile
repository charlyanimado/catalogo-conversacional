# Detecta docker o podman: la demo tiene que levantar en cualquiera de los dos.
RUNTIME := $(shell command -v docker >/dev/null 2>&1 && echo docker || echo podman)
IMAGE   := docker.io/library/postgres:16-alpine
NAME    := catalogo-db

.PHONY: up down logs db seed reset dev clean

up: ## levanta Postgres y deja la DB migrada + sembrada
	@$(RUNTIME) start $(NAME) 2>/dev/null || \
	 $(RUNTIME) run -d --name $(NAME) \
	   -e POSTGRES_PASSWORD=dev -e POSTGRES_DB=catalogo \
	   -p 5432:5432 $(IMAGE)
	@pnpm db:setup

down: ## para la base (los datos quedan)
	@$(RUNTIME) stop $(NAME)

logs:
	@$(RUNTIME) logs -f $(NAME)

reset: ## rehace migraciones y seed sobre la base viva
	@pnpm db:reset

dev: ## API + front en http://localhost:3000
	@pnpm dev

clean: ## borra el contenedor y todos los datos
	@$(RUNTIME) rm -f $(NAME) 2>/dev/null || true
