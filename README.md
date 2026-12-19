# DeployOps

A local, single-host deployment platform built as a DevOps portfolio project. The React dashboard controls a Node.js deployment worker, PostgreSQL state, Docker application containers, an NGINX traffic switch, and Prometheus/Grafana observability.

## Quick start (Windows 11 with Docker Desktop)

1. Extract this project into a normal folder and open PowerShell there.
2. Start Docker Desktop using the Linux containers engine. Run `docker info` until it succeeds.
3. Run:

   ```powershell
   node scripts/setup.mjs
   docker compose up --build -d
   docker compose ps
   ```

4. Open http://localhost:3000. Copy the ADMIN_TOKEN from your generated .env into the sign-in dialog. Treat it as a password. Never commit .env.
5. Grafana: http://localhost:3001 (username admin, password GRAFANA_PASSWORD in .env). Open the DeployOps overview dashboard.
6. Prometheus: http://localhost:9090.

The dashboard includes a clearly labeled read-only sample workspace when disconnected. The sample numbers are illustrative, not evidence of a live deployment.

## Deploy a real application

Copy the contents of sample-app into a **new public GitHub repository**, including its root Dockerfile and server.mjs. Use only a repository and Dockerfile you control and trust.
In DeployOps select New project, enter a unique slug such as demo-api, the HTTPS GitHub repository URL, branch main, container port 3000, /health and two replicas.
Click Deploy. Open Logs to follow clone, build, replica creation, readiness and cutover. After Ready, visit http://demo-api.localhost:8080. If your OS/browser cannot resolve that host, verify with `curl.exe -H "Host: demo-api.localhost" http://127.0.0.1:8080/`.

Change the sample app's default revision string in GitHub and deploy again. Refresh the app repeatedly: the container hostname may alternate between replicas. Roll back using the project's Rollback button. It checks the previous release before restoring traffic. To demonstrate failed readiness, set FAIL_READY=true using Secrets, redeploy, and verify the previous active release remains live. Remove the secret and deploy again. To demonstrate automatic rollback after a successful cutover, stop one active container using Docker Desktop; after the monitor detects unhealthy readiness, verify traffic returns to the retained healthy release.

## Architecture

```text
 Browser → React dashboard → Node HTTP API ──→ PostgreSQL
                                  │            Projects / releases / logs / secrets
       trusted GitHub repo ──→ worker
                                  │ clone → docker build → run candidate replicas
                                  │ readiness → validate NGINX → reload
                                  ▼
 Browser :8080 → NGINX → active replica 1 / replica 2
                         previous replicas retained for rollback

 Prometheus → /metrics → Grafana dashboard
```

- GitHub integration: validated public HTTPS repository and branch; manual queue and authenticated push webhook. Repeated webhook deliveries are deduplicated.
- CI/CD: worker clones the selected branch, builds a Docker image, launches candidate containers, checks HTTP readiness of every replica, then changes NGINX routing. GitHub Actions tests/builds the platform. A sample workflow tests the application then queues a deployment on a trusted self-hosted runner.
- NGINX: named virtual host per project, default round-robin load balancing, validated configuration and graceful reload. Failed candidates do not receive traffic.
- Blue-green: new releases have unique container names; prior release stays running. Older containers are cleaned up after successful cutover. Images are retained and require periodic manual cleanup.
- Rollback: manual or health-monitor-triggered return to the previous release, when one exists and is ready.
- Logs: persisted build and lifecycle messages, polled every second in the release log dialog. Not a WebSocket stream.
- Monitoring: Docker CPU and memory snapshots, deployment-state gauges and healthy project count. Grafana provisioning is included.
- Secrets: AES-256-GCM encrypted values in PostgreSQL; runtime injection only. Values aren't returned by the API and changes take effect on the next deployment.

## GitHub automation

Option A: configure a push webhook on a trusted repository using the route /api/webhook, JSON content and WEBHOOK_SECRET from .env. The webhook endpoint must be reachable from GitHub over HTTPS; localhost is not publicly reachable. Put only this webhook route behind an appropriately authenticated/secured ingress if you extend the lab, and do not expose the control plane or metrics. The webhook deploys the branch HEAD when the job runs, not necessarily the exact event SHA. Native push delivery starts the internal build/readiness pipeline without waiting for a separate external CI job.

Option B: sample-app/.github/workflows/deploy.yml provides a manually triggered GitHub Actions test → deploy workflow. Copy it into the sample repository and configure a trusted self-hosted runner labeled `deployops` on the Docker host with bash and curl, repository secret DEPLOYOPS_ADMIN_TOKEN, and variable DEPLOYOPS_PROJECT_ID (the numeric ID returned when creating the project or visible in API overview). Use a trusted private runner environment; never run untrusted pull requests on it. Do not enable both triggering mechanisms for the same branch unless duplicate deployments are desired. The runner queues releases, and the actual deployment continues asynchronously.

## Verification and interview preparation

```powershell
npm install
npm test
npm run build
docker compose logs -f api
docker compose ps
```

Capture evidence only after real execution: GitHub Actions green checks, Docker container list before/after cutover, NGINX routing response showing both replicas, successful deployment logs, rejected unhealthy candidate, automatic rollback logs, Grafana CPU/memory graphs. Explain why keeping the previous release reduces recovery time and why readiness is checked before routing. Add your own test results, screenshots and lessons to your GitHub README.

## Security and scope

**Local demonstration, trusted code only. Not a production or multi-tenant hosting service.** The backend mounts the Docker daemon socket, granting powerful host-level control. Never expose its API or accept strangers' repositories. Docker builds may run repository-provided code and containers can access each other on the shared runtime network. The API, Grafana, PostgreSQL and reverse proxy lack a production TLS/SSO/RBAC setup; published ports are loopback-only and PostgreSQL is not published. Container secrets are visible to a trusted Docker administrator via inspect. The worker is single-instance and serial; there is no distributed lock, resource quota across projects, exact GitHub SHA pinning, persistent build artifact registry, complete crash-atomic cutover, or automated key rotation. No custom domains or public hosted service are included. Do not enter production credentials.

Stop without deleting data: `docker compose down`. Application containers created by the worker are managed separately and may keep the runtime network in use; remove only the specific lab containers in Docker Desktop after identifying them. Database and monitoring volumes persist. To resume, run `docker compose up -d`. Avoid deleting unrelated images, containers or volumes.

## Validation status

Core unit tests cover input validation, authenticated webhook signatures, encryption, unique release groups and NGINX config generation, plus memory-unit conversion. Full integration verification requires Docker Desktop and internet access to fetch images and packages; this environment had neither a running Docker engine nor npm registry access. No live deployment or successful integration test is claimed.
