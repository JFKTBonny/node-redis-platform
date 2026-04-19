# node-redis-platform

Production-grade Node.js + Redis microservice with Kubernetes, multi-CI/CD, observability (EFK + Prometheus/Grafana), and chaos engineering built in from day one.

---

## Architecture

```
Internet → Ingress (nginx + TLS) → frontend (Node.js Express)
                                         ↕ ioredis
                                      Redis 7 (StatefulSet + PVC)

Observability:
  Logs  → Fluent Bit → Elasticsearch → Kibana
  Metrics → Prometheus → Grafana
```

---

## Prerequisites

| Tool | Version |
|------|---------|
| Docker + Compose | ≥ 24 |
| Node.js | ≥ 20 |
| kubectl | ≥ 1.29 |
| kustomize | ≥ 5 |
| Chaos Toolkit | ≥ 1.18 |

---

## Local development

```bash
# Clone and start the full stack (app + Redis + Prometheus + Grafana + EFK)
git clone https://github.com/myorg/node-redis-platform
cd node-redis-platform
cp .env.example .env          # fill in any overrides
docker compose up --build

# Services
#   Frontend  → http://localhost:3000
#   Grafana   → http://localhost:3001  (admin / admin)
#   Prometheus→ http://localhost:9090
#   Kibana    → http://localhost:5601
#   Redis     → localhost:6379
```

### Hot reload

The `frontend` service mounts `./frontend/src` into the container and runs `nodemon`, so code changes take effect instantly without rebuilding.

---

## Running tests

```bash
cd frontend
npm ci
npm test              # integration tests against a real Redis (testcontainers)
npm run test:cov      # with coverage report
npm run lint
```

---

## API reference

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Liveness probe — always 200 if process is alive |
| GET | `/ready` | Readiness probe — 200 if Redis is reachable |
| GET | `/metrics` | Prometheus metrics |
| GET | `/api/items` | List all items |
| GET | `/api/items/:id` | Fetch single item |
| POST | `/api/items` | Create item `{ name, value, ttl? }` |
| PUT | `/api/items/:id` | Update item |
| DELETE | `/api/items/:id` | Delete item |

---

## CI/CD pipelines

Three pipelines are provided — use whichever fits your team:

| System | Entry point | Notes |
|--------|-------------|-------|
| **Drone** | `ci/drone/.drone.yml` | Kubernetes-native, steps run as pods |
| **Jenkins** | `ci/jenkins/Jenkinsfile` | Declarative, ephemeral k8s agent, manual prod gate |
| **GitHub Actions** | `ci/github-actions/ci.yml` | OIDC auth to Docker Hub, environment protection rules |

All three pipelines follow the same flow:

```
install → lint + test (parallel) → build & push image → deploy staging → smoke test → deploy prod
```

Secrets required (set in your CI system):

```
DOCKER_USERNAME / DOCKER_PASSWORD
KUBECONFIG_STAGING  (base64-encoded kubeconfig)
KUBECONFIG_PROD     (base64-encoded kubeconfig)
SLACK_WEBHOOK
```

---

## Kubernetes deployment

```bash
# Apply to staging
kubectl apply -k k8s/overlays/staging

# Apply to production (pin the image SHA first)
cd k8s/overlays/prod
kustomize edit set image myorg/frontend:<SHA>
kubectl apply -k .
kubectl rollout status deployment/frontend -n production
```

### Secrets

Secrets are **not** committed. Generate `secrets.env` from your secret manager before applying:

```bash
# Example: pull from AWS SSM
aws ssm get-parameter --name /prod/redis-url --with-decryption \
  | jq -r '.Parameter.Value' \
  | xargs -I{} echo "url={}" > k8s/overlays/prod/secrets.env
```

---

## Observability

### Metrics (Grafana)

Open http://localhost:3001 (local) or your Grafana ingress URL.

The pre-built dashboard (`infra/prometheus/grafana-dashboard.json`) covers:
- Request rate, error %, p50/p95/p99 latency (RED method)
- Redis memory, connections, ops/sec
- Kubernetes replica count and pod restarts

### Logs (Kibana)

Open http://localhost:5601. Create an index pattern `frontend-logs-*` to start querying structured JSON logs from the application.

### Alerts

Alerts are defined in `infra/prometheus/alertrules.yml`:

| Alert | Condition | Severity |
|-------|-----------|----------|
| HighErrorRate | 5xx rate > 5% for 2 min | critical |
| SlowResponseTime | p95 > 1 s for 5 min | warning |
| NoTraffic | 0 req/s for 5 min | warning |
| RedisDown | redis_up == 0 | critical |
| RedisHighMemory | memory > 85% | warning |
| PodCrashLooping | restart rate > 0.1/15 min | critical |
| HPAAtMaxReplicas | replicas == maxReplicas for 10 min | warning |

---

## Chaos engineering

Experiments live in `chaos/experiments/`. Run them with Chaos Toolkit:

```bash
pip install chaostoolkit chaostoolkit-kubernetes

# Run Redis failure experiment (staging)
export FRONTEND_URL=http://frontend-svc.staging
export K8S_NAMESPACE=staging
chaos run chaos/experiments/redis-failure.json

# Run network latency experiment
chaos run chaos/experiments/network-latency.json

# Run pod eviction experiment
chaos run chaos/experiments/pod-eviction.json
```

Journals and logs are written to `chaos/reports/` and are gitignored — only the experiment definitions are committed.

---

## Project structure

```
node-redis-platform/
├── frontend/               Node.js Express app
│   ├── src/
│   │   ├── routes/         API route handlers
│   │   ├── middlewares/    Logger, error handler
│   │   └── utils/          Shared helpers
│   ├── tests/              Jest + testcontainers integration tests
│   ├── server.js           Entrypoint (Redis client, metrics, graceful shutdown)
│   ├── package.json
│   └── Dockerfile          Multi-stage: deps / development / test / production
├── redis/
│   ├── redis.conf          Production Redis configuration
│   └── init.sh             ACL user bootstrap script
├── k8s/
│   ├── base/               Deployment, Service, Ingress, StatefulSet, HPA
│   ├── overlays/prod/      Production Kustomize overlay
│   ├── overlays/staging/   Staging Kustomize overlay
│   └── rbac/               ServiceAccounts and RBAC for app + CI runner
├── ci/
│   ├── drone/              Drone pipeline (.drone.yml)
│   ├── jenkins/            Jenkinsfile + ephemeral pod template
│   └── github-actions/     GitHub Actions workflow
├── infra/
│   ├── efk/                Fluent Bit config, parsers, ECK Elasticsearch + Kibana
│   └── prometheus/         Prometheus config, alert rules, Grafana dashboard
└── chaos/
    └── experiments/        Chaos Toolkit experiment definitions (JSON)
```

---

## Contributing

1. Branch from `develop`
2. All tests must pass (`npm test`)
3. Lint must be clean (`npm run lint`)
4. Open a PR — the GitHub Actions pipeline runs automatically
5. Merges to `main` trigger staging deploy + prod deploy (with manual gate in Jenkins)

---

## License

MIT
# node-redis-platform
