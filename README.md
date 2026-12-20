# node-redis-platform

Node.js + Redis microservice with Kubernetes manifests, CI/CD for three systems, observability (EFK + Prometheus/Grafana/Alertmanager) and chaos experiments.

---

## Architecture

```
Internet → Ingress (nginx + TLS) → frontend (Node.js Express, 1–10 pods via HPA)
                                         ↕ ioredis (ACL user app_user)
                                      Redis 7 (StatefulSet + PVC, redis_exporter sidecar)

Observability:
  Logs    → Fluent Bit → Elasticsearch → Kibana
  Metrics → Prometheus → Grafana, alerts → Alertmanager
```

**What Redis is here:** a TTL'd store. Every item is written with an expiry (default 1 h), and Redis evicts least-recently-used keys under memory pressure (`allkeys-lru`). AOF persistence makes restarts warm, not lossless: up to ~1 s of writes can be lost. Redis runs as a single instance, so a Redis restart is a short outage, during which the API answers `503` (verified by `chaos/experiments/redis-failure.json`).

---

## Prerequisites

| Tool | Version |
|------|---------|
| Docker + Compose | ≥ 24 |
| Node.js | ≥ 20 |
| kubectl | ≥ 1.29 |
| kustomize | ≥ 5 (only for `kustomize edit`; `kubectl apply -k` has it built in) |
| Chaos Toolkit | ≥ 1.18 (+ `chaostoolkit-kubernetes`), only for chaos experiments |
| kind, helm | optional: local Kubernetes testing and Chaos Mesh (see [TESTING.md](TESTING.md)) |

> **Windows:** `redis/` contains symlinks. Clone with `git config --global core.symlinks true` (and Developer Mode enabled), or Compose won't find `redis.conf`.

---

## Local development

```bash
cp .env.example .env          # adjust passwords if you like (SECRETS.md §1)
docker compose up --build

# Services
#   Frontend     → http://localhost:3000
#   Grafana      → http://localhost:3001  (admin / admin)
#   Prometheus   → http://localhost:9090
#   Alertmanager → http://localhost:9093
#   Kibana       → http://localhost:5601
#   Elasticsearch→ http://localhost:9200
#   Redis exporter → http://localhost:9121/metrics
#   Redis        → localhost:6379
```

On every start, `redis/init.sh` creates two least-privilege ACL users: `app_user` (only `items:*` keys, only the commands the app uses) and `redis_exporter` (read-only introspection). The app and the exporter log in with these. The `default` user (`REDIS_PASSWORD`) is for admin use only.

App and Redis logs go to Fluent Bit through Docker's `fluentd` logging driver. In Kibana, create a data view for `frontend-logs-*`. `docker compose logs` still works.

### Hot reload

The `frontend` service mounts `./frontend/src` and `server.js` into the container and runs `nodemon`, so code changes take effect without rebuilding.

---

## Running tests

For the full sequence (unit to Kubernetes to chaos), with the purpose of every test, see **[TESTING.md](TESTING.md)**.

```bash
cd frontend
npm ci
npm test              # integration tests against a real Redis (testcontainers; needs Docker)
npm run test:cov      # + coverage report and coverage/junit.xml
npm run lint

# Alert rules
promtool test rules infra/prometheus/alertrules.test.yml
```

---

## API reference

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Liveness: 200 while the process is alive (never depends on Redis) |
| GET | `/ready` | Readiness: 200 if Redis is reachable, 503 if not or while shutting down |
| GET | `/metrics` | Prometheus metrics |
| GET | `/api/items` | List all items |
| GET | `/api/items/:id` | Fetch a single item |
| POST | `/api/items` | Create item `{ name, value, ttl? }` (`ttl`: integer seconds, 1–2592000, default 3600) |
| PUT | `/api/items/:id` | Update `name`, `value` and/or `ttl`. Other fields are ignored; the remaining TTL is kept unless `ttl` is given |
| DELETE | `/api/items/:id` | Delete item |

Errors are JSON `{ "error": "..." }`. Invalid input → `400`. Redis unavailable → `503` with `Retry-After`. Every response carries an `x-request-id`; an incoming one is reused.

---

## CI/CD pipelines

GitHub Actions is the primary pipeline. Drone and Jenkins implement the same flow for teams that use them.

| System | Entry point | Notes |
|--------|-------------|-------|
| **GitHub Actions** | `.github/workflows/ci.yml` | Lint/test, config validation, e2e on kind, Trivy scan, env-protected deploys |
| **Drone** | `ci/drone/.drone.yml` | Set the repo's config path to this file; repo must be Trusted (privileged DinD for tests) |
| **Jenkins** | `ci/jenkins/Jenkinsfile` | Set Script Path to this file; agent pod from `ci/jenkins/pod-template.yaml`; manual prod gate |

Flow:

```
lint + test ─┐
validate ────┴→ e2e on kind (PRs too) → build → scan → push :<sha> → deploy staging → smoke test → deploy prod
```

Deploys always use the commit tag (`myorg/frontend:<7-char sha>`), never `latest`. Dependabot (`.github/dependabot.yml`) opens weekly update PRs for npm packages, images and actions.

Secrets each CI system needs (same values, different names). **[SECRETS.md](SECRETS.md)** explains how to obtain each one and how to enter it in each system:

| Purpose | GitHub Actions (repo/environment secrets) | Drone | Jenkins (credential IDs) |
|---------|-------------------------------------------|-------|--------------------------|
| Docker Hub login | `DOCKER_USERNAME`, `DOCKER_PASSWORD` | `docker_username`, `docker_password` | `dockerhub-creds` (username/password) |
| Staging cluster | `KUBECONFIG_STAGING` (base64 kubeconfig) | `kubeconfig_staging` (Vault) | `kubeconfig-staging` (secret file) |
| Production cluster | `KUBECONFIG_PROD` (base64 kubeconfig) | `kubeconfig_prod` (Vault) | `kubeconfig-prod` (secret file) |
| Slack notifications | `SLACK_WEBHOOK` (incoming-webhook URL) | `slack_webhook` | Slack plugin global config |

---

## Kubernetes deployment

### Cluster requirements

The manifests assume these are already installed in the cluster:

| Component | Why |
|-----------|-----|
| [ingress-nginx](https://kubernetes.github.io/ingress-nginx/) | the Ingress uses `ingressClassName: nginx` and nginx rate-limit annotations |
| [cert-manager](https://cert-manager.io/) with ClusterIssuers `letsencrypt-prod` and `letsencrypt-staging` | TLS certificates for the Ingress |
| [metrics-server](https://github.com/kubernetes-sigs/metrics-server) | the HPA scales on CPU/memory and does nothing without it |
| A CNI that enforces NetworkPolicy (Calico, Cilium, …) | otherwise the Redis NetworkPolicy is silently ignored |
| A default StorageClass | the Redis PVC (5Gi; 1Gi in staging) |

### Placeholders to replace

| Placeholder | Where |
|-------------|-------|
| `myorg/frontend` | image name: `k8s/base/deployment.yaml`, both overlays, `.github/workflows/ci.yml`, `ci/drone/.drone.yml`, `ci/jenkins/Jenkinsfile` |
| `app.example.com`, `staging.example.com` | `k8s/base/ingress.yaml`, both overlays, smoke tests in all three pipelines |

### One-time setup per environment (cluster admin)

```bash
NS=staging    # or production
kubectl create namespace $NS

# Deploy identity for CI (a pipeline can't grant itself RBAC), then its kubeconfig
kubectl apply -n $NS -f k8s/rbac/ci-runner.yaml
./scripts/make-ci-kubeconfig.sh $NS > $NS.kubeconfig   # upload to CI, then delete. See SECRETS.md §4
```

### Secrets

The `redis-secret` Secret is **not** in git and **not** created by CI. Create it once per namespace (key meanings, rotation and GitOps options are in [SECRETS.md](SECRETS.md) §2):

```bash
ADMIN=$(openssl rand -hex 24); APP=$(openssl rand -hex 24); EXPORTER=$(openssl rand -hex 24)
kubectl -n $NS create secret generic redis-secret \
  --from-literal=password="$ADMIN" \
  --from-literal=app-password="$APP" \
  --from-literal=exporter-password="$EXPORTER" \
  --from-literal=url="redis://app_user:$APP@redis-headless:6379"
```

(For GitOps, manage the same keys with External Secrets or Sealed Secrets.)

### Deploy

Always pin the image to a commit SHA first. The overlays default to `:latest` only as a placeholder, and with `imagePullPolicy: IfNotPresent` a node that already has some `:latest` image cached would keep running that old one. CI does this pinning automatically.

```bash
cd k8s/overlays/staging            # or k8s/overlays/prod
kustomize edit set image myorg/frontend:<SHA>
kubectl apply -k .
kubectl rollout status deployment/frontend -n staging   # or -n production
```

What's in the base: Deployment (non-root, read-only root filesystem, seccomp, startup/liveness/readiness probes, preStop drain), HPA (staging 1–3, prod 3–10), PodDisruptionBudget, Ingress, Redis StatefulSet with `redis_exporter` sidecar, and a NetworkPolicy so that only frontend pods can reach Redis.

---

## Observability

### Metrics (Grafana)

Open http://localhost:3001 (local) or your Grafana ingress URL. The provisioned dashboard (`infra/prometheus/grafana-dashboard.json`) covers:
- Request rate, error %, p50/p95/p99 latency (RED method)
- Redis memory, connections, ops/sec
- Kubernetes replica count and pod restarts (needs kube-state-metrics)

In Kubernetes, pods carry `prometheus.io/*` scrape annotations (app on `:3000`, Redis exporter on `:9121`). Use a Prometheus that honours them (e.g. kube-prometheus-stack with annotation-based scraping) and load `infra/prometheus/alertrules.yml`.

### Logs

- **Local:** Kibana at http://localhost:5601, data view `frontend-logs-*`.
- **Kubernetes:** install the ECK operator, then `kubectl apply -k infra/efk`. This gives a 3-node Elasticsearch with security on, Kibana, and a Fluent Bit DaemonSet that ships `frontend`/`redis` pod logs over TLS. See the header of `infra/efk/elasticsearch-operator.yaml`.

App logs are structured JSON (pino): `timestamp`, `level`, `msg`, `req`, `res`, `responseTime`.

### Alerts

Defined in `infra/prometheus/alertrules.yml` (unit tests in `alertrules.test.yml`) and routed by Alertmanager (`infra/prometheus/alertmanager.yml`; add a Slack/PagerDuty receiver there):

| Alert | Condition | Severity |
|-------|-----------|----------|
| FrontendDown | scrape target down for 1 min | critical |
| HighErrorRate | 5xx > 5% of requests for 2 min | critical |
| SlowResponseTime | p95 > 1 s for 5 min | warning |
| NoTraffic | 0 non-probe req/s for 5 min | warning |
| RedisDown | redis_up == 0 for 1 min | critical |
| RedisExporterDown | exporter not scraped for 2 min | warning |
| RedisHighMemory | memory > 85% of maxmemory | warning |
| RedisTooManyConnections | > 100 clients | warning |
| PodCrashLooping | > 3 restarts in 15 min | critical |
| HPAAtMaxReplicas | replicas == maxReplicas for 10 min | warning |

---

## Chaos engineering

Experiments live in `chaos/experiments/`. Run them with Chaos Toolkit. Always pass these flags: they make the hypothesis be checked *during* the fault, which is what can fail a run.

```bash
pip install chaostoolkit chaostoolkit-kubernetes
export FRONTEND_URL=http://frontend-svc.staging K8S_NAMESPACE=staging
FLAGS="--hypothesis-strategy=continuously --hypothesis-frequency=2 --fail-fast"
mkdir -p chaos/reports

# Redis crash: 503 not 500, self-recovery, data survives
chaos --log-file chaos/reports/redis-failure.log run $FLAGS \
  --journal-path chaos/reports/redis-failure.json chaos/experiments/redis-failure.json

# 200 ms latency to Redis stays within the 1 s SLO. Needs Chaos Mesh, once per cluster:
#   helm repo add chaos-mesh https://charts.chaos-mesh.org
#   helm install chaos-mesh chaos-mesh/chaos-mesh -n chaos-mesh --create-namespace \
#     --set chaosDaemon.runtime=containerd --set chaosDaemon.socketPath=/run/containerd/containerd.sock
chaos --log-file chaos/reports/network-latency.log run $FLAGS \
  --journal-path chaos/reports/network-latency.json chaos/experiments/network-latency.json

# Losing a frontend pod causes no errors (needs >= 2 replicas, e.g. production)
chaos --log-file chaos/reports/pod-eviction.log run $FLAGS \
  --journal-path chaos/reports/pod-eviction.json chaos/experiments/pod-eviction.json
```

`FRONTEND_URL` must reach the Service from where you run `chaos`: in-cluster DNS, the ingress, or `kubectl proxy` with `http://localhost:8001/api/v1/namespaces/staging/services/frontend-svc:80/proxy`. Without `--journal-path`/`--log-file`, Chaos Toolkit writes `journal.json` and `chaostoolkit.log` into the current directory. The commands above keep them in `chaos/reports/`, which is gitignored.

---

## Project structure

```
node-redis-platform/
├── .github/
│   ├── workflows/ci.yml    GitHub Actions pipeline (primary)
│   └── dependabot.yml      Weekly dependency updates
├── frontend/               Node.js Express app
│   ├── src/
│   │   ├── routes/         API route handlers + validation
│   │   ├── middlewares/    HTTP access logging (pino-http)
│   │   ├── lib/            Shared logger
│   │   └── utils/          HTTP errors, async handler, Redis-outage detection
│   ├── tests/              Jest + testcontainers integration tests
│   ├── server.js           Entrypoint (Redis client, metrics, graceful shutdown)
│   └── Dockerfile          Multi-stage: deps / development / test / production
├── redis/                  Symlinks to k8s/base/redis/ (used by docker compose)
├── k8s/
│   ├── base/               Deployment, Service, Ingress, HPA, PDB, NetworkPolicy, Redis StatefulSet
│   │   └── redis/          redis.conf + init.sh (ACL bootstrap), shared with compose
│   ├── overlays/staging/   Staging overlay
│   ├── overlays/prod/      Production overlay
│   └── rbac/               CI runner RBAC + token (applied once by an admin)
├── scripts/                make-ci-kubeconfig.sh (CI credentials)
├── ci/
│   ├── drone/              Drone pipeline
│   └── jenkins/            Jenkinsfile + agent pod template
├── infra/
│   ├── efk/                Fluent Bit (compose + k8s), ECK Elasticsearch + Kibana
│   └── prometheus/         Prometheus, alert rules + tests, Alertmanager, Grafana
└── chaos/
    └── experiments/        Chaos Toolkit experiments
```

---

## Contributing

1. Branch from `main`.
2. `npm run lint` and `npm test` must pass.
3. Open a PR. GitHub Actions runs lint, tests, config validation and an e2e deploy on kind.
4. Merging to `main` builds, scans and pushes the image, then deploys to staging and then production (gate production with required reviewers on the GitHub `production` environment).

---

## License

MIT
