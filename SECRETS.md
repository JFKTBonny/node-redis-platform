# Secrets: how to get and configure them

Every credential this project uses: where it comes from, how to create it, and where to put it. **None of these values belong in git.** `.env`, `*.kubeconfig` and `secrets.env` are gitignored.

## Checklist

| # | Secret | Needed for | Created by | Stored in |
|---|--------|-----------|------------|-----------|
| 1 | Local passwords (`.env`) | docker compose | you (random) | `.env` |
| 2 | `redis-secret` (4 keys) | the app + Redis in Kubernetes | you (random) | Kubernetes Secret, per namespace |
| 3 | Docker Hub username + access token | CI pushes the image | Docker Hub | each CI system |
| 4 | CI kubeconfig (staging, production) | CI deploys | `scripts/make-ci-kubeconfig.sh` | each CI system |
| 5 | Slack webhook / bot token | deploy notifications | Slack | each CI system |
| 6 | Elasticsearch `elastic` password | Kibana login, Fluent Bit | ECK (automatic) | Kubernetes Secret (nothing to do) |

Steps 7–9 show how to enter 3–5 in **GitHub Actions**, **Drone** and **Jenkins**. You only need the system(s) you use.

To generate a strong random value anywhere below:

```bash
openssl rand -hex 24
```

---

## 1. Local development (`.env`)

```bash
cp .env.example .env
```

Then edit the values:

| Variable | Used by | Notes |
|----------|---------|-------|
| `REDIS_PASSWORD` | Redis `default` (admin) user | only for you / `redis-cli` |
| `APP_REDIS_PASSWORD` | `app_user`, which the frontend logs in as | |
| `EXPORTER_REDIS_PASSWORD` | `redis_exporter` user | |
| `GRAFANA_PASSWORD` | Grafana `admin` login | |

The defaults work as-is for a laptop. Change them if the machine is shared or the ports are reachable from a network. Redis applies new values on its next start (`docker compose up -d --force-recreate redis frontend redis-exporter`), because `init.sh` re-creates the ACL users every time.

---

## 2. `redis-secret` in Kubernetes

One Secret per namespace (`staging`, `production`), with four keys:

| Key | Used by | What it is |
|-----|---------|-----------|
| `password` | Redis | password of the `default` (admin) user |
| `app-password` | Redis (`init.sh`) | password of `app_user` |
| `exporter-password` | Redis (`init.sh`) + exporter sidecar | password of `redis_exporter` |
| `url` | frontend | `redis://app_user:<app-password>@redis-headless:6379`, which must embed the same `app-password` |

Create it (cluster admin, once per namespace, **before** the first deploy):

```bash
NS=staging   # then repeat with NS=production, using NEW random values
ADMIN=$(openssl rand -hex 24); APP=$(openssl rand -hex 24); EXPORTER=$(openssl rand -hex 24)
kubectl -n $NS create secret generic redis-secret \
  --from-literal=password="$ADMIN" \
  --from-literal=app-password="$APP" \
  --from-literal=exporter-password="$EXPORTER" \
  --from-literal=url="redis://app_user:$APP@redis-headless:6379"
```

Check it: `kubectl -n $NS get secret redis-secret -o jsonpath='{.data}' | jq 'keys'` should list the four keys.

Keep a copy in your password manager or secret manager (AWS Secrets Manager, Vault, …). For GitOps, sync the same four keys with External Secrets Operator or Sealed Secrets instead of creating the Secret by hand.

**Rotating:** recreate the Secret with new values, then restart Redis first and the frontend second:

```bash
kubectl -n $NS create secret generic redis-secret ...same flags, new values... \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n $NS rollout restart statefulset/redis   && kubectl -n $NS rollout status statefulset/redis
kubectl -n $NS rollout restart deployment/frontend && kubectl -n $NS rollout status deployment/frontend
```

Between the two restarts the app still has the old password, so its pods go not-ready and clients get `503` for a short time. Do it in a quiet period.

---

## 3. Docker Hub credentials

CI pushes `myorg/frontend:<sha>`. Use an **access token**, not your account password: it can be scoped and revoked.

1. Sign in at <https://hub.docker.com> → avatar → **Account settings** → **Personal access tokens** → **Generate new token**.
2. Description: `node-redis-platform CI`, access permissions: **Read & Write**.
3. Copy the token now; it's shown only once.

You end up with two values:

- **username**: your Docker Hub username (or the organization's robot/service account)
- **token**: the value you just copied

Also make sure the repository `myorg/frontend` exists (or that your account can create it), with `myorg` replaced by your namespace.

---

## 4. CI kubeconfig (one per environment)

CI deploys as the `ci-runner-sa` service account. It can manage exactly the objects in the overlay, in one namespace, and **cannot read Secrets**. Never give CI your own admin kubeconfig.

With your admin kubectl context pointing at the target cluster:

```bash
# once per namespace: service account, role, binding and a long-lived token
kubectl apply -n staging    -f k8s/rbac/ci-runner.yaml
kubectl apply -n production -f k8s/rbac/ci-runner.yaml

# build the kubeconfigs (they contain a credential; *.kubeconfig is gitignored)
./scripts/make-ci-kubeconfig.sh staging    > staging.kubeconfig
./scripts/make-ci-kubeconfig.sh production > production.kubeconfig
```

Check one before you upload it:

```bash
KUBECONFIG=staging.kubeconfig kubectl auth can-i patch deployments   # yes
KUBECONFIG=staging.kubeconfig kubectl auth can-i get secrets         # no
```

Notes:

- **API server reachability:** the `server:` address in the file must be reachable from your CI runners. GitHub-hosted runners come from the public internet, so a private cluster API endpoint needs self-hosted runners, or an allow-list for GitHub's IP ranges.
- **Rotating:** `kubectl -n <ns> delete secret ci-runner-token && kubectl apply -n <ns> -f k8s/rbac/ci-runner.yaml`, then re-run the script and update the CI secret. Deleting the Secret revokes the old token immediately.
- **Formats differ per CI system:** GitHub Actions and Drone expect the file **base64-encoded** (the pipelines decode it); Jenkins expects the **raw file**.
- Once uploaded, delete the local copies: `rm staging.kubeconfig production.kubeconfig`.

---

## 5. Slack

**Incoming webhook** (GitHub Actions and Drone):

1. <https://api.slack.com/apps> → **Create New App** → **From scratch** → name it `deploy-bot`, pick your workspace.
2. **Incoming Webhooks** → switch **Activate Incoming Webhooks** on → **Add New Webhook to Workspace** → pick `#deployments` → **Allow**.
3. Copy the URL (`https://hooks.slack.com/services/T…/B…/…`). A webhook always posts to the channel chosen here.

**Bot token** (Jenkins Slack Notification plugin):

1. Same app → **OAuth & Permissions** → Bot Token Scopes: add `chat:write` → **Install to Workspace**.
2. Copy the **Bot User OAuth Token** (`xoxb-…`).
3. In Slack, invite the bot to the channel: `/invite @deploy-bot` in `#deployments`.

Slack is optional: without it, only the notification steps fail. In GitHub Actions the Slack step runs last, so it doesn't affect the deploy.

---

## 6. Elasticsearch / Kibana (Kubernetes)

Nothing to create: ECK generates the `elastic` user's password, and Fluent Bit reads it from the Secret automatically. To log in to Kibana as `elastic`:

```bash
kubectl -n elastic-system get secret elasticsearch-es-elastic-user \
  -o jsonpath='{.data.elastic}' | base64 -d; echo
```

For day-to-day use, create personal users or SSO in Kibana rather than sharing `elastic`.

---

## 7. GitHub Actions

The workflow reads `DOCKER_*` as **repository** secrets and `KUBECONFIG_*` as **environment** secrets, so each kubeconfig is only available to the job that deploys to that environment.

**In the web UI:** repository → **Settings** → **Secrets and variables** → **Actions** for repository secrets; **Settings** → **Environments** → `staging` / `production` → **Environment secrets** for the kubeconfigs.

**Or with the GitHub CLI** (`gh auth login` first, run inside the repo):

```bash
# environments (also where the production approval gate lives)
gh api --method PUT "repos/{owner}/{repo}/environments/staging"    > /dev/null
gh api --method PUT "repos/{owner}/{repo}/environments/production" > /dev/null

# repository secrets (values read from the prompt, so they stay out of shell history)
gh secret set DOCKER_USERNAME
gh secret set DOCKER_PASSWORD          # the Docker Hub access token
gh secret set SLACK_WEBHOOK            # the incoming-webhook URL

# environment secrets (base64-encoded kubeconfig)
base64 -w0 staging.kubeconfig    | gh secret set KUBECONFIG_STAGING --env staging
base64 -w0 production.kubeconfig | gh secret set KUBECONFIG_PROD    --env production

gh secret list; gh secret list --env staging; gh secret list --env production
```

(On macOS, use `base64 -i file` instead of `base64 -w0 file`.)

**Production approval gate:** **Settings** → **Environments** → `production` → **Required reviewers** → add people or teams. Optionally, under **Deployment branches and tags**, allow only `main`.

Secrets are not passed to workflows triggered by pull requests from forks. That's expected: PR runs only do test, validate and e2e, which need no secrets.

---

## 8. Drone

**Repository secrets** (Drone UI: repo → **Settings** → **Secrets**, or the `drone` CLI):

```bash
export DRONE_SERVER=https://drone.example.com DRONE_TOKEN=<your token from the Drone UI>
REPO=myorg/node-redis-platform

drone secret add --repository $REPO --name docker_username --data <docker-hub-username>
drone secret add --repository $REPO --name docker_password --data <docker-hub-token>
drone secret add --repository $REPO --name slack_webhook   --data <webhook-url>
```

**Kubeconfigs from Vault** (what `.drone.yml` expects): requires the drone-vault secret extension connected to your runner. Store the **base64-encoded** file at the paths the pipeline reads (KV v2 engine mounted at `secret/`):

```bash
vault kv put secret/drone/kubeconfig-staging value="$(base64 -w0 staging.kubeconfig)"
vault kv put secret/drone/kubeconfig-prod    value="$(base64 -w0 production.kubeconfig)"
```

**No Vault?** Store them as ordinary repository secrets instead, and delete the two `kind: secret` documents at the bottom of `ci/drone/.drone.yml`:

```bash
drone secret add --repository $REPO --name kubeconfig_staging --data "$(base64 -w0 staging.kubeconfig)"
drone secret add --repository $REPO --name kubeconfig_prod    --data "$(base64 -w0 production.kubeconfig)"
```

Also in the repo settings: mark the repository **Trusted** (the test step's DinD service runs privileged), and set **Configuration** to `ci/drone/.drone.yml`.

---

## 9. Jenkins

**Manage Jenkins** → **Credentials** → (global) → **Add Credentials**. The IDs must match the Jenkinsfile exactly:

| ID | Kind | Value |
|----|------|-------|
| `dockerhub-creds` | Username with password | Docker Hub username + **access token** as the password |
| `kubeconfig-staging` | Secret file | upload `staging.kubeconfig` (**raw**, not base64) |
| `kubeconfig-prod` | Secret file | upload `production.kubeconfig` (**raw**) |

**Slack:** install the *Slack Notification* plugin → **Manage Jenkins** → **System** → **Slack**: Workspace = your workspace subdomain, Credential = **Add** → *Secret text* with the `xoxb-…` bot token, Default channel = `#deployments` → **Test Connection**.

**Agent pods:** the Kubernetes cloud's namespace needs the `ci-runner-sa` service account (`kubectl apply -n <jenkins-agents-ns> -f k8s/rbac/ci-runner.yaml`), and must allow one privileged container (DinD).

**Approvers:** the production `input` step accepts `team-lead` and `devops` (`submitter` in the Jenkinsfile). Create those users or groups in Jenkins, or change the list.
