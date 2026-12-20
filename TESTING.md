# Testing guide

The test steps in the order to run them, from fastest and cheapest to slowest. Each step lists **what to run**, **what you should see**, and **why the test exists**. A failure in an early step makes the later steps pointless, so stop and fix it first.

| # | Stage | Needs | Time |
|---|-------|-------|------|
| 1 | Static checks (lint, config validation) | Node, Docker | ~1 min |
| 2 | Integration tests | Node, Docker | ~10 s |
| 3 | Alert rule tests | Docker or `promtool` | ~5 s |
| 4 | Production image | Docker | ~1 min |
| 5 | Local stack (docker compose) | Docker, ~4 GB RAM | ~3 min |
| 6 | Kubernetes (kind) | kind, kubectl | ~5 min |
| 7 | Logging on Kubernetes (optional) | kind, ~3 GB extra RAM | ~5 min |
| 8 | Chaos experiments | kind, Python | ~5 min |
| 9 | Cleanup | | |

Steps 1–4 run on every push in GitHub Actions; the core of step 6 runs there too, as the `e2e` job.

---

## 1. Static checks

### 1.1 Lint the app

```bash
cd frontend && npm ci && npm run lint
```

**Expect:** no output and exit code 0.
**Purpose:** catches bugs that don't need running code to find: unused variables, `==` instead of `===`, missing braces. Also enforces a consistent style across `src/`, `server.js` and `tests/`.

### 1.2 Build the Kubernetes manifests

```bash
kubectl kustomize k8s/overlays/staging > /dev/null && echo ok
kubectl kustomize k8s/overlays/prod    > /dev/null && echo ok
kubectl kustomize infra/efk            > /dev/null && echo ok
```

**Expect:** `ok` three times.
**Purpose:** shows the overlays can be rendered at all. Before the fixes they couldn't: the base referenced a file outside its folder, which kustomize refuses, so `kubectl apply -k` failed for every environment.

### 1.3 Validate Prometheus, Alertmanager, Fluent Bit and workflow config

```bash
docker run --rm -v "$PWD/infra/prometheus:/etc/prometheus:ro" --entrypoint promtool \
  prom/prometheus:v2.53.2 check config /etc/prometheus/prometheus.yml
docker run --rm -v "$PWD/infra/prometheus:/p:ro" --entrypoint amtool \
  prom/alertmanager:v0.27.0 check-config /p/alertmanager.yml
docker run --rm -v "$PWD/infra/efk:/fluent-bit/etc:ro" -e ES_HOST=x -e ES_PASSWORD=y \
  fluent/fluent-bit:3.1.9 -c /fluent-bit/etc/fluent-bit.conf --dry-run
docker run --rm -v "$PWD/infra/efk:/fluent-bit/etc:ro" \
  fluent/fluent-bit:3.1.9 -c /fluent-bit/etc/fluent-bit-compose.conf --dry-run
docker run --rm -v "$PWD:/repo" -w /repo rhysd/actionlint:latest
```

**Expect:** `SUCCESS` from promtool, a summary from amtool, `configuration test is successful` twice, and no output from actionlint.
**Purpose:** a typo in these files only shows up when the service starts, often long after the change. These checks catch it in seconds.

---

## 2. Integration tests

```bash
cd frontend && npm run test:cov
```

**Expect:** `Tests: 27 passed`. Jest exits by itself, and `coverage/junit.xml` exists (Jenkins reads it).

The tests start a real Redis in Docker (testcontainers), because the app is a thin layer over Redis and a mock would hide exactly the bugs that matter. They run in the order below; the last group stops Redis, so it must stay last.

| Group | Test | Purpose |
|-------|------|---------|
| Health probes | `GET /health` returns 200 | The liveness probe works. If it fails, Kubernetes restarts the pod in a loop. |
| | `GET /ready` returns 200 with Redis up | The readiness probe reports a healthy dependency, so the pod receives traffic. |
| Items API | `POST` creates an item | Basic write path; the response includes the id and TTL. |
| | `GET /:id` fetches it | Basic read path; the stored value round-trips unchanged. |
| | `GET /items` lists it | Listing works (it uses `SCAN`, which doesn't block Redis the way `KEYS` does). |
| | `PUT` updates and keeps the TTL | An update must not reset or remove the item's expiry. |
| | `PUT` ignores other fields | A client can't overwrite `createdAt` or `id` (mass-assignment protection). |
| | `DELETE` removes it | Basic delete path. |
| | `GET` after delete → 404 | The delete really happened. |
| | `PUT` after delete → 404 | An update can't bring a deleted item back (`SET ... XX`). |
| Input validation | 7 × bad `POST` body → 400 | Missing or empty name, non-string name, missing value, negative/fractional/non-numeric `ttl`. Before the fix, a negative `ttl` caused a 500. |
| | Malformed JSON → 400 | A broken request body is the client's fault, not a server error. |
| | Empty `PUT` → 400 | An update with nothing to change is rejected. |
| | Unknown id → 404 | Missing items give 404, not 500. |
| | Corrupt stored value is skipped | One bad value in Redis can't break the whole list endpoint. |
| Observability | Metrics labelled by route template | `/api/items/:id`, never the raw URL, so every random id doesn't become a new metric series. Error responses keep the `/api` prefix (that was a bug found while testing). |
| | Incoming `x-request-id` echoed | A request can be followed across the ingress, the app and the logs. |
| | `x-request-id` generated if missing | Every request is traceable, even without an upstream id. |
| Redis down | `/ready` → 503 | Kubernetes stops sending traffic to the pod while Redis is unreachable. |
| | API → 503 + `Retry-After` | Clients get "try again later", not a misleading 500 "bug". |
| | `/health` still 200 | Liveness must not depend on Redis, or a Redis outage would make Kubernetes restart every app pod and turn a dependency problem into a crash loop. |

---

## 3. Alert rule tests

```bash
promtool test rules infra/prometheus/alertrules.test.yml
# or, without promtool installed:
docker run --rm -v "$PWD/infra/prometheus:/p:ro" -w /p --entrypoint promtool \
  prom/prometheus:v2.53.2 test rules alertrules.test.yml
```

**Expect:** `SUCCESS`.

| Test | Purpose |
|------|---------|
| 2% errors → HighErrorRate does **not** fire | Guards against the old bug: the original formula returned 100% whenever any 5xx happened, so it paged on a single error. |
| 10% errors → HighErrorRate fires | The alert still fires when it should, with the right labels and message. |
| Only probe traffic → NoTraffic fires | Kubernetes probes hit `/health` constantly; they must not count as real traffic, or the alert could never fire. |
| maxmemory 0 → RedisHighMemory does **not** fire | With no memory limit set, the ratio is infinite; that must not page. |
| 15 restarts in 15 min → PodCrashLooping fires | The old threshold (0.1 restarts per *second*) could never be reached. |

---

## 4. Production image

```bash
docker build --target production -t myorg/frontend:local frontend/
docker run --rm --entrypoint sh myorg/frontend:local -c 'id; ls /app; ls /app/node_modules/.bin | grep -c jest'
```

**Expect:** `uid=1000(node)`; `/app` holds only `node_modules package.json server.js src`; jest count `0`.
**Purpose:** shows the image runs as non-root, contains no dev tools or test files, and has tini (before the fix the image couldn't start at all, because `/sbin/tini` was missing). In CI, Trivy then scans this image for known vulnerabilities.

---

## 5. Local stack (docker compose)

### 5.1 Start everything

```bash
cp .env.example .env
docker compose up -d --build
docker compose ps
docker logs redis 2>&1 | grep init
```

**Expect:** every service `Up` (frontend, redis and elasticsearch `healthy`), and `[init] ACL users: app_user default redis_exporter`.
**Purpose:** the full stack starts from a clean checkout with one command, and the Redis ACL users are created.

### 5.2 Exercise the API

```bash
curl -s localhost:3000/ready
ID=$(curl -s -XPOST localhost:3000/api/items -H 'content-type: application/json' \
      -d '{"name":"a","value":1}' | jq -r .id)
curl -s -XPUT localhost:3000/api/items/$ID -H 'content-type: application/json' -d '{"value":2}'
curl -s localhost:3000/api/items
curl -s -o /dev/null -w '%{http_code}\n' -XPOST localhost:3000/api/items \
  -H 'content-type: application/json' -d '{"name":"a","value":1,"ttl":-5}'
```

**Expect:** ready; the item created, updated and listed; the last command prints `400`.
**Purpose:** a smoke test of the real container setup (networking, environment variables, Redis login as `app_user`).

### 5.3 Redis least privilege

```bash
docker exec redis redis-cli --user app_user --pass apppassword --no-auth-warning SET other:key 1
docker exec redis redis-cli --user app_user --pass apppassword --no-auth-warning KEYS '*'
```

**Expect:** `NOPERM` for both.
**Purpose:** if the app is compromised, it can only touch its own `items:*` keys and can't run expensive or dangerous commands.

### 5.4 Metrics, alerting, dashboards

```bash
curl -s localhost:9121/metrics | grep -E '^redis_(up|memory_max_bytes) '
curl -s localhost:9090/api/v1/targets | jq -r '.data.activeTargets[] | "\(.labels.job) \(.health)"'
curl -s localhost:9090/api/v1/alertmanagers | jq '.data.activeAlertmanagers'
curl -s -u admin:admin localhost:3001/api/search | jq -r '.[].title'
```

**Expect:** `redis_up 1` and a non-zero `redis_memory_max_bytes`; all targets `up`; one Alertmanager; the dashboard `node-redis-platform`.
**Purpose:** the monitoring chain is wired end to end. `redis_memory_max_bytes` matters specifically: the RedisHighMemory alert depends on it, and the old config hid it by renaming the `CONFIG` command.

### 5.5 Logs reach Elasticsearch

```bash
for i in 1 2 3; do curl -s localhost:3000/api/items/nope > /dev/null; done; sleep 10
curl -s 'localhost:9200/_cat/indices/frontend-logs-*?v'
curl -s 'localhost:9200/frontend-logs-*/_search?size=1&q=res.statusCode:404' | jq '.hits.hits[0]._source'
```

**Expect:** a `frontend-logs-YYYY.MM.DD` index, and a document with separate fields (`level`, `msg`, `req`, `res`).
**Purpose:** logs can be searched by field in Kibana. Before the fix, the compose setup dropped every log line.

### 5.6 Redis outage and self-recovery

```bash
docker stop redis; sleep 2
for p in /health /ready /api/items; do echo "$p $(curl -s -o /dev/null -w '%{http_code}' localhost:3000$p)"; done
docker start redis; sleep 8
for p in /ready /api/items; do echo "$p $(curl -s -o /dev/null -w '%{http_code}' localhost:3000$p)"; done
docker restart redis; sleep 8
curl -s -o /dev/null -w '%{http_code}\n' localhost:3000/api/items
```

**Expect:** during the outage `200 / 503 / 503`; afterwards `200 200`; after the restart `200`.
**Purpose:** the app degrades cleanly and recovers without anyone stepping in. The restart case matters because the ACL users live in memory: if `init.sh` didn't run on every Redis start, the app would lose access after any restart.

---

## 6. Kubernetes (kind)

### 6.1 Cluster, image, namespace, secret

```bash
kind create cluster --name nrp-test
docker build --target production -t myorg/frontend:test frontend/
kind load docker-image myorg/frontend:test --name nrp-test

kubectl create namespace staging
A=$(openssl rand -hex 12)
kubectl -n staging create secret generic redis-secret \
  --from-literal=password=$(openssl rand -hex 12) \
  --from-literal=app-password=$A \
  --from-literal=exporter-password=$(openssl rand -hex 12) \
  --from-literal=url="redis://app_user:$A@redis-headless:6379"
```

**Purpose:** reproduces the one-time setup from the README ("Secrets") the way an operator would do it.

### 6.2 Deploy the staging overlay

```bash
T=$(mktemp -d)   # temporary overlay so the repo's image tag isn't modified
cat > $T/kustomization.yaml <<EOF
resources: [$(realpath --relative-to=$T k8s/overlays/staging)]
images: [{ name: myorg/frontend, newTag: test }]
EOF
kubectl apply -k $T
kubectl -n staging rollout status statefulset/redis   --timeout=180s
kubectl -n staging rollout status deployment/frontend --timeout=180s
kubectl -n staging get pods
```

**Expect:** `frontend-…` 1/1 and `redis-0` 2/2 (Redis plus the exporter sidecar), both with **0 restarts**.
**Purpose:** the manifests really deploy. Zero restarts shows the start-order fix: Kubernetes doesn't wait for Redis, and the app used to crash until Redis was up.

### 6.3 API through the Service

```bash
kubectl -n staging port-forward svc/frontend-svc 18080:80 &
curl -s -XPOST localhost:18080/api/items -H 'content-type: application/json' -d '{"name":"k8s","value":1}'
curl -s localhost:18080/api/items
kubectl -n staging exec redis-0 -c redis -- wget -qO- localhost:9121/metrics | grep '^redis_up'
```

**Expect:** the item created and listed; `redis_up 1`.
**Purpose:** a smoke test inside the cluster, including the exporter sidecar.

### 6.4 NetworkPolicy

```bash
kubectl -n staging run np1 --rm -i --restart=Never --image=redis:7.2-alpine -- \
  sh -c 'timeout 5 redis-cli -h redis-headless ping || echo BLOCKED'
kubectl -n staging run np2 --rm -i --restart=Never --labels=app=frontend --image=redis:7.2-alpine -- \
  sh -c 'timeout 5 redis-cli -h redis-headless ping || echo BLOCKED'
```

**Expect:** first `BLOCKED`, second `NOAUTH Authentication required` (it got through to Redis).
**Purpose:** only frontend pods can reach Redis. Note: this needs a CNI that enforces NetworkPolicy (kind's default CNI does).

### 6.5 Redis pod failure and persistence

```bash
kubectl -n staging delete pod redis-0 --wait=false; sleep 3
curl -s -o /dev/null -w '%{http_code}\n' localhost:18080/api/items      # 503
kubectl -n staging wait --for=condition=ready pod/redis-0 --timeout=120s; sleep 5
curl -s localhost:18080/api/items | grep -c k8s                            # 1
```

**Expect:** `503` while Redis is gone, then the item from 6.3 is still there.
**Purpose:** the PVC and AOF persistence keep data across a pod restart, and the app recovers by itself.

### 6.6 Zero-downtime rolling update

```bash
kubectl -n staging run loadgen --restart=Never --image=curlimages/curl:8.10.1 --command -- \
  sh -c 'end=$(($(date +%s)+45)); while [ $(date +%s) -lt $end ]; do
           curl -s -o /dev/null -m 2 -w "%{http_code}\n" http://frontend-svc/api/items; sleep 0.1; done'
sleep 5; kubectl -n staging rollout restart deploy/frontend
kubectl -n staging rollout status deploy/frontend; sleep 30
kubectl -n staging logs loadgen | sort | uniq -c
```

**Expect:** only `200` lines (about 300 of them).
**Purpose:** a deploy doesn't drop requests. This covers `maxUnavailable: 0`, the readiness probe, the `preStop` delay and graceful shutdown together.

### 6.7 CI permissions

```bash
kubectl apply -n staging -f k8s/rbac/ci-runner.yaml
kubectl apply -k $T --as=system:serviceaccount:staging:ci-runner-sa
kubectl -n staging auth can-i get secrets --as=system:serviceaccount:staging:ci-runner-sa
```

**Expect:** the apply succeeds; `can-i` says `no`.
**Purpose:** the CI service account can deploy everything in the overlay but can't read secrets (least privilege).

### 6.8 Production overlay

```bash
kubectl create namespace production
kubectl apply -k k8s/overlays/prod --dry-run=server
```

**Expect:** every object listed as `created (server dry run)`.
**Purpose:** the API server accepts the production manifests without deploying a second copy.

---

## 7. Logging on Kubernetes (optional, heavy)

```bash
kubectl create -f https://download.elastic.co/downloads/eck/2.14.0/crds.yaml
kubectl apply  -f https://download.elastic.co/downloads/eck/2.14.0/operator.yaml
# On a laptop, shrink Elasticsearch to 1 node with a temporary overlay (same idea as 6.2),
# patching /spec/nodeSets/0/count to 1. On a real cluster:
kubectl apply -k infra/efk
kubectl -n elastic-system get elasticsearch     # wait for HEALTH green/yellow

PW=$(kubectl -n elastic-system get secret elasticsearch-es-elastic-user -o jsonpath='{.data.elastic}' | base64 -d)
kubectl -n elastic-system exec elasticsearch-es-default-0 -c elasticsearch -- \
  curl -sk -u "elastic:$PW" "https://localhost:9200/_cat/indices/frontend-logs-*?v"
kubectl -n elastic-system logs ds/fluent-bit | grep -c 'cannot increase buffer'
```

**Expect:** a `frontend-logs-*` index with documents carrying `kubernetes.pod_name` and labels; the buffer warning count is `0`.
**Purpose:** Fluent Bit reads containerd logs, attaches pod metadata, and ships to Elasticsearch over TLS with security on. The old config read the Docker log path, which containerd clusters don't have.

---

## 8. Chaos experiments

```bash
python3 -m venv .venv && .venv/bin/pip install chaostoolkit chaostoolkit-kubernetes
kubectl proxy --port=8001 &
export FRONTEND_URL=http://localhost:8001/api/v1/namespaces/staging/services/frontend-svc:80/proxy
export K8S_NAMESPACE=staging
FLAGS="--hypothesis-strategy=continuously --hypothesis-frequency=2 --fail-fast"
```

The flags matter: Chaos Toolkit only *records* checks placed in `method`. The steady-state hypothesis is what can fail a run, and these flags make it run *during* the fault, not only before and after. `kubectl proxy` goes through the Service, so it keeps working when individual pods die (a `port-forward` would break).

| # | Experiment | Command | Expect | Purpose |
|---|-----------|---------|--------|---------|
| 8.1 | Redis crash | `chaos run $FLAGS chaos/experiments/redis-failure.json` | `completed`, not deviated | Hard-kills Redis. Clients must never see a 500 (only 200/404/503), Redis must come back by itself, and an item written before the crash must survive. |
| 8.2 | Network latency | install Chaos Mesh (`helm repo add chaos-mesh https://charts.chaos-mesh.org`, then `helm install chaos-mesh chaos-mesh/chaos-mesh -n chaos-mesh --create-namespace --set chaosDaemon.runtime=containerd --set chaosDaemon.socketPath=/run/containerd/containerd.sock`), then `chaos run $FLAGS chaos/experiments/network-latency.json` | `completed`; requests ~400 ms during, ~6 ms after; no `networkchaos` left | Adds 200 ms to Redis traffic. The API must stay under the 1 s SLO and the 2 s Redis timeout must not trigger. The rollback must remove the fault. |
| 8.3 | Pod loss | `kubectl -n staging patch hpa frontend-hpa -p '{"spec":{"minReplicas":2}}'`, then `chaos run $FLAGS chaos/experiments/pod-eviction.json` | `completed`, not deviated | Kills one of two frontend pods. No request may fail, and the Deployment must restore the replica count. |

To read what the method probes recorded, open the journal: every activity should have `status: succeeded`. By default Chaos Toolkit writes `journal.json` and `chaostoolkit.log` to the current directory; add `--journal-path chaos/reports/<name>.json` (and `chaos --log-file chaos/reports/<name>.log run ...`) to keep them in the gitignored `chaos/reports/`.

---

## 9. Cleanup

```bash
docker compose down -v           # local stack + its volumes
kind delete cluster --name nrp-test
kill %1 %2 2>/dev/null           # port-forward / kubectl proxy
rm -rf .venv
```
