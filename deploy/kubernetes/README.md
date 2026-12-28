# Deploying `testfaf` on Kubernetes

Run the `testfaf` server in your own Kubernetes cluster and fan test shards out across nodes as ephemeral Pods (`isolation: "kubernetes"`).

Works on any conformant cluster (k3s, kind, minikube, EKS, GKE, AKS, bare-metal kubeadm) with zero cluster-admin permissions:

- The server runs in the `testfaf` namespace with `TESTFAF_ALLOWED_ISOLATIONS=kubernetes` so callers cannot execute code in-process inside the server Pod.
- Ephemeral shard Pods run in a separate `testfaf-shards` namespace enforcing the Kubernetes **Restricted** Pod Security Standard (`pod-security.kubernetes.io/enforce: restricted`) and a default deny-all `NetworkPolicy` *(requires a CNI plugin that enforces `NetworkPolicy`, such as Calico or Cilium — verify enforcement in your cluster before running untrusted workloads)*.
- The server's `ServiceAccount` only holds namespace-scoped RBAC in `testfaf-shards` (`pods: create/get/delete`, `pods/log: get`, `configmaps: create/delete`) and has no permissions in the `testfaf` namespace.

## Quickstart (in-cluster server + ephemeral shard Pods)

1. Create the server namespace and required bearer auth Secret:

   ```bash
   export TESTFAF_API_TOKEN="$(openssl rand -hex 32)"
   kubectl create namespace testfaf
   kubectl -n testfaf create secret generic testfaf-auth \
     --from-literal=api-token="$TESTFAF_API_TOKEN"
   ```

2. Apply the Kustomize bundle (creates `testfaf-shards`, RBAC, `NetworkPolicy`, ConfigMap, PVC, Deployment, and Service):

   ```bash
   kubectl apply -k deploy/kubernetes
   kubectl -n testfaf rollout status deployment/testfaf
   ```

3. Forward the service locally and verify `/health`:

   ```bash
   kubectl -n testfaf port-forward svc/testfaf 8787:8787
   curl -s http://127.0.0.1:8787/health
   # { ..., "defaultIsolation": "kubernetes", "kubernetesConfigured": true, "authEnabled": true, ... }
   ```

   *(Note: `kubernetesConfigured` indicates that Kubernetes credentials/config are present, not that a live API probe succeeded.)*

4. Run tests against the cluster:

   ```bash
   TESTFAF_API_TOKEN="$TESTFAF_API_TOKEN" \
     bunx testfaf ci . --url http://127.0.0.1:8787 --shards 8
   ```

## Running `testfaf` locally against a cluster (kubeconfig)

You do not have to deploy the server into the cluster to use `isolation: "kubernetes"`. Run `testfaf serve` on your workstation or CI runner and it will read `TESTFAF_K8S_KUBECONFIG`, `KUBECONFIG`, or `~/.kube/config` (including mTLS client certificates, bearer tokens, and `exec` credential plugins for EKS/GKE/AKS):

```bash
TESTFAF_ISOLATION=kubernetes \
TESTFAF_K8S_NAMESPACE=testfaf-shards \
TESTFAF_K8S_IMAGE=ghcr.io/johnstryder/testfaf:latest \
bunx testfaf serve
```

## How ephemeral shard Pods work

For each uncached shard, `testfaf`:

1. Packs the workspace tree (skipping VCS, dependency, and build-cache directories at any depth: `.git`, `node_modules`, `.next`, `.turbo`, `dist`, `build`, `out`, `coverage`, `.venv`, `venv`, `.pixi`, `__pycache__`, `target`, `.gradle`, `.build`, `.lake`, `.blood`, `obj`, `vendor`, `.testfaf`; preserving safe in-root symlinks as tar symlinks while skipping any symlink escaping the workspace root) into a gzipped tarball split across immutable `ConfigMap` chunks (`<= 640 KiB` raw each, capped at `16 MiB` uncompressed including tar framing / `4 MiB` compressed per shard).
2. Creates a locked-down one-shot `Pod` (`restartPolicy: Never`, `enableServiceLinks: false`, `automountServiceAccountToken: false`, `runAsNonRoot: true`, `capabilities.drop: ["ALL"]`, `seccompProfile: RuntimeDefault`, bounded `emptyDir` volumes for `/workspace` and `/tmp`).
3. Extracts the archive, runs the test command under the shard timeout, and frames separate `stdout`, `stderr`, exit code, and timeout state in container logs so JUnit reports (`failedTests`) stay intact.
4. Deletes both the `Pod` and its `ConfigMap`(s) with retries in `finally`. `activeDeadlineSeconds` ensures runaway Pods terminate even if the server crashes, though terminated Pods/ConfigMaps from a hard server crash must be reaped manually by label (`kubectl -n testfaf-shards delete pod,cm -l app.kubernetes.io/component=shard`).

## Custom shard images & dependencies

Like the Cloudflare backend, `node_modules` and other dependency directories are not uploaded inside shard ConfigMaps. The default image (`ghcr.io/johnstryder/testfaf:latest`) includes Bun, `git`, and standard POSIX tools.

Because shard Pods mount an ephemeral `emptyDir` over `/workspace`, **do not bake dependencies into `/workspace/node_modules`** (the mount hides anything placed there). Instead, install dependencies in an ancestor directory such as `/node_modules` so Node/Bun module resolution finds them from `/workspace`, and put `/node_modules/.bin` on `PATH` (server-side `<rootDir>/node_modules/.bin/<tool>` paths are rewritten to bare `<tool>` names inside Pods):

```dockerfile
FROM ghcr.io/johnstryder/testfaf:latest
USER root
WORKDIR /
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
ENV PATH="/node_modules/.bin:${PATH}"
USER bun
```

Pin your extended image to a release tag or digest in [configmap.yaml](./configmap.yaml) (`TESTFAF_K8S_IMAGE`), and set `TESTFAF_K8S_IMAGE_PULL_SECRET` for private registries. Similarly, toolchains installed inside excluded directories (`vendor/bin/phpunit`, `vendor/bin/pest`, `.pixi` for Mojo) are not uploaded and should be preinstalled on `PATH` inside your shard image. Changing `TESTFAF_K8S_IMAGE` or `TESTFAF_K8S_RUNTIME_CLASS` automatically invalidates cached Kubernetes shard results.

## Sandboxed runtimes (Kata Containers / gVisor)

If your cluster exposes a microVM or user-space kernel `RuntimeClass` (such as `kata` or `gvisor`), set `TESTFAF_K8S_RUNTIME_CLASS` in [configmap.yaml](./configmap.yaml) so every shard Pod runs inside that runtime class.

## Configuration reference

| Variable | Default | Meaning |
|---|---|---|
| `TESTFAF_ALLOWED_ISOLATIONS` | *(empty: all)* | Comma-separated isolation allowlist (set to `kubernetes` in cluster manifests). |
| `TESTFAF_K8S_NAMESPACE` | In-cluster SA namespace, kubeconfig context namespace, or `default` | Namespace for ephemeral shard Pods and ConfigMaps (`testfaf-shards` in cluster manifests). |
| `TESTFAF_K8S_IMAGE` | `ghcr.io/johnstryder/testfaf:latest` | Container image used for shard Pods (pin a release tag or digest in production). |
| `TESTFAF_K8S_IMAGE_PULL_POLICY` | `IfNotPresent` | Pod `imagePullPolicy` (`Always`, `IfNotPresent`, `Never`). |
| `TESTFAF_K8S_IMAGE_PULL_SECRET` | *(empty)* | Optional `imagePullSecrets` name for private images. |
| `TESTFAF_K8S_SERVICE_ACCOUNT` | *(empty)* | Optional `serviceAccountName` for shard Pods (`automountServiceAccountToken` stays `false`). |
| `TESTFAF_K8S_RUNTIME_CLASS` | *(empty)* | Optional `runtimeClassName` (e.g. `kata`, `gvisor`). |
| `TESTFAF_K8S_RUN_AS_NON_ROOT` | `true` | Enforce `runAsNonRoot: true` on shard Pods (Restricted Pod Security compliant). |
| `TESTFAF_K8S_RUN_AS_USER` | `1000` (when non-root) | Numeric UID/GID/`fsGroup` for shard Pods (set empty to inherit image `USER`). |
| `TESTFAF_K8S_SCRATCH_SIZE_LIMIT` | `1Gi` | Size cap for `/workspace`, `/tmp` `emptyDir` volumes and container `ephemeral-storage`. |
| `TESTFAF_K8S_CPU_REQUEST` / `_LIMIT` | `500m` / `2` | Per-shard container CPU request and limit (empty omits). |
| `TESTFAF_K8S_MEMORY_REQUEST` / `_LIMIT` | `512Mi` / `2Gi` | Per-shard container memory request and limit (empty omits). |
| `TESTFAF_K8S_POLL_INTERVAL_MS` | `250` | Pod status poll interval in milliseconds. |
| `TESTFAF_K8S_KUBECONFIG` | `KUBECONFIG` / `~/.kube/config` | Explicit kubeconfig path when running outside a cluster. |
| `TESTFAF_K8S_CONTEXT` | `current-context` | Kubeconfig context name override. |
| `TESTFAF_K8S_API_SERVER` | *(auto)* | Explicit Kubernetes API server URL override. |
| `TESTFAF_K8S_TOKEN` | *(auto)* | Explicit Bearer token override. |
| `TESTFAF_K8S_CA_CERT` | *(auto)* | Explicit path to API server CA PEM file. |
| `TESTFAF_K8S_INSECURE_SKIP_TLS_VERIFY` | `false` | Skip TLS verification against the API server (dev clusters only). |
