# Deploying `testfaf` on Kubernetes

Run the `testfaf` server in your own Kubernetes cluster and fan test shards out across nodes as ephemeral Pods (`isolation: "kubernetes"`).

Works on any conformant cluster (k3s, kind, minikube, EKS, GKE, AKS, bare-metal kubeadm) with zero cluster-admin permissions — RBAC is scoped strictly to the `testfaf` namespace.

## Quickstart (in-cluster server + ephemeral shard Pods)

1. *(Recommended before exposing outside the cluster)* Create an auth secret:

   ```bash
   kubectl create namespace testfaf
   kubectl -n testfaf create secret generic testfaf-auth \
     --from-literal=api-token="$(openssl rand -hex 32)"
   ```

2. Apply the Kustomize bundle:

   ```bash
   kubectl apply -k deploy/kubernetes
   kubectl -n testfaf rollout status deployment/testfaf
   ```

3. Forward the service locally and verify `/health`:

   ```bash
   kubectl -n testfaf port-forward svc/testfaf 8787:8787
   curl -s http://127.0.0.1:8787/health
   # { ..., "defaultIsolation": "kubernetes", "kubernetesConfigured": true, ... }
   ```

4. Run tests against the cluster:

   ```bash
   bunx testfaf ci . --url http://127.0.0.1:8787 --shards 8
   ```

## Running `testfaf` locally against a cluster (kubeconfig)

You do not have to deploy the server into the cluster to use `isolation: "kubernetes"`. Run `testfaf serve` on your workstation or CI runner and it will automatically read `TESTFAF_K8S_KUBECONFIG`, `KUBECONFIG`, or `~/.kube/config` (including client certificates, bearer tokens, and `exec` credential plugins for EKS/GKE/AKS):

```bash
TESTFAF_ISOLATION=kubernetes \
TESTFAF_K8S_NAMESPACE=testfaf \
TESTFAF_K8S_IMAGE=ghcr.io/johnstryder/testfaf:latest \
bunx testfaf serve
```

## How ephemeral shard Pods work

For each uncached shard, `testfaf`:

1. Packs the shard's workspace files (or minimal import closure on large monorepos) into a gzipped tarball and writes it to immutable `ConfigMap` chunk(s) in `TESTFAF_K8S_NAMESPACE`.
2. Creates a one-shot `Pod` (`restartPolicy: Never`, `automountServiceAccountToken: false`, `capabilities.drop: ["ALL"]`, `seccompProfile: RuntimeDefault`) mounting the bundle read-only plus ephemeral `emptyDir` volumes for `/workspace` and `/tmp`.
3. Extracts the archive, runs the runner command under the shard timeout, and frames separate `stdout`, `stderr`, and exit code in container logs so JUnit reports and failure parsing stay intact.
4. Deletes both the `Pod` and its `ConfigMap`(s) immediately in a `finally` block (with `activeDeadlineSeconds` as a cluster-side safety net).

## Custom shard images (Python, Go, Rust, JVM, ...)

The default image (`ghcr.io/johnstryder/testfaf:latest`) includes Bun, `git`, and standard POSIX utilities. Extend it with any extra toolchains your suites need, push it to your registry, and set `TESTFAF_K8S_IMAGE` in [configmap.yaml](./configmap.yaml) (plus `TESTFAF_K8S_IMAGE_PULL_SECRET` for private registries).

## Sandboxed runtimes (Kata Containers / gVisor)

If your cluster exposes a microVM or user-space kernel `RuntimeClass` (such as `kata` or `gvisor`), set `TESTFAF_K8S_RUNTIME_CLASS` in [configmap.yaml](./configmap.yaml) so every shard Pod runs inside that runtime class.

## Configuration reference

| Variable | Default | Meaning |
|---|---|---|
| `TESTFAF_K8S_NAMESPACE` | In-cluster SA namespace, kubeconfig context namespace, or `default` | Namespace for ephemeral shard Pods and ConfigMaps. |
| `TESTFAF_K8S_IMAGE` | `ghcr.io/johnstryder/testfaf:latest` | Container image used for shard Pods. |
| `TESTFAF_K8S_IMAGE_PULL_POLICY` | `IfNotPresent` | Pod `imagePullPolicy` (`Always`, `IfNotPresent`, `Never`). |
| `TESTFAF_K8S_IMAGE_PULL_SECRET` | *(empty)* | Optional `imagePullSecrets` name for private images. |
| `TESTFAF_K8S_SERVICE_ACCOUNT` | *(empty)* | Optional `serviceAccountName` for shard Pods (`automountServiceAccountToken` stays `false`). |
| `TESTFAF_K8S_RUNTIME_CLASS` | *(empty)* | Optional `runtimeClassName` (e.g. `kata`, `gvisor`). |
| `TESTFAF_K8S_CPU_REQUEST` / `_LIMIT` | `500m` / `2` | Per-shard container CPU request and limit (empty omits). |
| `TESTFAF_K8S_MEMORY_REQUEST` / `_LIMIT` | `512Mi` / `2Gi` | Per-shard container memory request and limit (empty omits). |
| `TESTFAF_K8S_POLL_INTERVAL_MS` | `250` | Pod status poll interval in milliseconds. |
| `TESTFAF_K8S_KUBECONFIG` | `KUBECONFIG` / `~/.kube/config` | Explicit kubeconfig path when running outside a cluster. |
| `TESTFAF_K8S_CONTEXT` | `current-context` | Kubeconfig context name override. |
| `TESTFAF_K8S_API_SERVER` | *(auto)* | Explicit Kubernetes API server URL override. |
| `TESTFAF_K8S_TOKEN` | *(auto)* | Explicit Bearer token override. |
| `TESTFAF_K8S_CA_CERT` | *(auto)* | Explicit path to API server CA PEM file. |
| `TESTFAF_K8S_INSECURE_SKIP_TLS_VERIFY` | `false` | Skip TLS verification against the API server (dev clusters only). |
