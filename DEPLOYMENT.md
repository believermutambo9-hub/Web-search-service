# Web Search Service deployment

This repository contains the standalone Veritas web-search application and its SearXNG provider integration.

## Architecture

- `web-search`: Express API and React UI.
- `searxng`: private metasearch service used by the API through Docker's internal service DNS.
- The API calls SearXNG at `http://searxng:8080` inside the Compose network. SearXNG is not exposed publicly; its host port is bound to localhost for local diagnostics only.
- The existing provider fallback chain remains in place. SearXNG being unavailable must not be represented as a successful search.

## Run locally with Docker Compose

Requirements: Docker Engine and the Docker Compose plugin.

1. Copy the example environment file:

   ```sh
   cp .env.example .env
   ```

2. Generate a strong SearXNG secret and put it in `.env` as `SEARXNG_SECRET`:

   ```sh
   openssl rand -hex 32
   ```

3. Add the Gemini key and any optional search/football provider keys to `.env`. Never commit `.env`.

4. Start both containers:

   ```sh
   docker compose up --build -d
   docker compose ps
   ```

5. Check the API and SearXNG:

   ```sh
   curl http://localhost:3000/api/search/status
   curl "http://localhost:8080/search?q=Zambia&format=json"
   ```

6. Open the app at http://localhost:3000.

To inspect logs or stop the stack:

```sh
docker compose logs -f web-search searxng
docker compose down
```

The named `searxng-cache` volume is retained by `docker compose down`; use `docker compose down -v` only if you intentionally want to delete that cache.

## Environment variables

- `SEARXNG_URL`: SearXNG base URL used by the search provider. Compose overrides this to `http://searxng:8080` for the private Docker network.
- `SEARXNG_SECRET`: required secret for the SearXNG instance. Keep it private and rotate it if exposed.
- `ZED_SEARCH_API_KEY`: required shared bearer secret for Zed's authenticated `POST /api/search/direct` integration. Configure the same value as `WEB_SEARCH_SERVICE_API_KEY` in Zed; keep the service on a private network and never commit the secret.
- `TAVILY_API_KEY`, `SERPER_API_KEY`, `BRAVE_API_KEY`: optional search fallbacks.
- `GEMINI_API_KEY`: required for AI synthesis and chat.
- Football API keys remain optional and are not required to run general web search.

## Deployment safety

The Compose stack is for local/self-hosted Docker environments. A managed host such as Render does not deploy a multi-container Compose file as one service. For a hosted deployment, provision the web API and SearXNG as separate services in the same region/private network, then set `SEARXNG_URL` to the SearXNG private address. Keep SearXNG private and do not create a public route to its JSON endpoint.

No hosted services are created by adding these files. Confirm the hosting provider, region, and service plan before provisioning anything that may incur charges.
