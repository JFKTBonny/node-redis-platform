#!/usr/bin/env bash
# Build a kubeconfig for CI that authenticates as ci-runner-sa in ONE namespace.
#
#   ./scripts/make-ci-kubeconfig.sh staging    > staging.kubeconfig
#   ./scripts/make-ci-kubeconfig.sh production > production.kubeconfig
#
# Prerequisite (cluster admin, once per namespace):
#   kubectl apply -n <ns> -f k8s/rbac/ci-runner.yaml
#
# Uses your CURRENT kubectl context to read the cluster address and CA.
# The output contains a credential: never commit it (*.kubeconfig is gitignored).
set -euo pipefail

NS="${1:?usage: $0 <namespace>}"

# Wait for the token controller to fill in the Secret
for _ in $(seq 1 30); do
  TOKEN=$(kubectl -n "$NS" get secret ci-runner-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d || true)
  [ -n "$TOKEN" ] && break
  sleep 1
done
[ -n "${TOKEN:-}" ] || { echo "no token in secret $NS/ci-runner-token — did you apply k8s/rbac/ci-runner.yaml?" >&2; exit 1; }

SERVER=$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')
CA=$(kubectl -n "$NS" get secret ci-runner-token -o jsonpath='{.data.ca\.crt}')

cat <<KUBECONFIG
apiVersion: v1
kind: Config
clusters:
  - name: target
    cluster:
      server: ${SERVER}
      certificate-authority-data: ${CA}
users:
  - name: ci-runner-sa
    user:
      token: ${TOKEN}
contexts:
  - name: ci
    context:
      cluster: target
      user: ci-runner-sa
      namespace: ${NS}
current-context: ci
KUBECONFIG
