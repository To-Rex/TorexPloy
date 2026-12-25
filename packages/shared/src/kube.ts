/**
 * Kubernetes vocabulary shared by the control plane and the dashboard.
 *
 * Every refusal and failure a cluster adds carries one of these codes, and the
 * dashboard has a translation for each: a code that is not in a list here has
 * no text. Codes the platform already had keep their name and are not repeated
 * (`proxy`, `pull_failed`, `health_timeout`, `crash`, `oom`, `not_responding`).
 */

/**
 * Why a cluster row is not `ready` (`ServerDto.statusReason`), or why adding one was refused.
 * The four the API client gives (`kube_unreachable`, `kube_unauthorized`, `kube_forbidden`, `kube_api`) end a deployment too.
 */
export const KUBE_SERVER_REASONS = [
  'kubeconfig_invalid',
  'kubeconfig_exec',
  'kubeconfig_files',
  'kubeconfig_address',
  'kubeconfig_expiring',
  'kube_unreachable',
  'kube_unauthorized',
  'kube_forbidden',
  'kube_api',
  'kube_other_panel',
  'kube_in_use',
  'kube_starting',
  'kube_proxy',
  'k3s_missing',
  'k3s_installing',
  'k3s_install_failed',
  'k3s_unsupported',
  'k3s_too_small',
  'k3s_machine_in_use',
  'k3s_firewall',
  'sudo_required',
  'ssh_forwarding_disabled',
] as const;
export type KubeServerReason = (typeof KUBE_SERVER_REASONS)[number];

/** Why a machine could not join a cluster, or a node could not be removed. */
export const KUBE_NODE_REASONS = ['kube_node_network', 'kube_node_running', 'kube_node_exists'] as const;
export type KubeNodeReason = (typeof KUBE_NODE_REASONS)[number];

/** Why a deployment to a cluster failed, beyond the reasons every deployment has. */
export const KUBE_DEPLOY_REASONS = ['unschedulable', 'push_failed', 'kube_registry_missing', 'kube_arch_mismatch', 'name_taken', 'no_storage_class'] as const;
export type KubeDeployReason = (typeof KUBE_DEPLOY_REASONS)[number];

/** Why a request was refused: `kubernetes` and `not_docker` for what only a Docker server can do, `not_kubernetes` for what only a cluster can. */
export const KUBE_REFUSALS = ['kubernetes', 'not_docker', 'not_kubernetes', 'kube_metrics_missing', 'registry_in_use', 'registry_local', 'service_private'] as const;
export type KubeRefusal = (typeof KUBE_REFUSALS)[number];

/** Why a cluster that works cannot serve domains yet (`ServerDto.kubernetes.issue`). */
export const KUBE_ISSUES = ['kube_no_address', 'kube_ports_taken'] as const;
export type KubeIssue = (typeof KUBE_ISSUES)[number];

/**
 * Gives the panel an account of its own on a cluster whose kubeconfig signs in through a program
 * (managed clouds), and prints a kubeconfig for it: run it where `kubectl` already works.
 *
 * Standard output is the kubeconfig and nothing else; progress goes to standard error. Running it
 * again changes nothing and prints the same token. It is one subshell without comments, so pasting
 * it into a terminal neither ends that terminal on a failure nor trips a shell that reads `#` as a command.
 */
export const KUBE_ACCESS_SCRIPT = `(
set -eu
kubectl apply -f - >&2 <<'EOF'
apiVersion: v1
kind: ServiceAccount
metadata:
  name: torexploy
  namespace: kube-system
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: torexploy
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: cluster-admin
subjects:
- kind: ServiceAccount
  name: torexploy
  namespace: kube-system
---
apiVersion: v1
kind: Secret
metadata:
  name: torexploy-token
  namespace: kube-system
  annotations:
    kubernetes.io/service-account.name: torexploy
type: kubernetes.io/service-account-token
EOF
tries=0
until token=$(kubectl -n kube-system get secret torexploy-token -o jsonpath='{.data.token}') && [ -n "$token" ]; do
  tries=$((tries + 1))
  if [ "$tries" -ge 60 ]; then
    printf '%s\\n' 'The cluster did not issue a token for the torexploy account within a minute.' >&2
    exit 1
  fi
  sleep 1
done
token=$(printf '%s' "$token" | base64 -d)
server=$(kubectl config view --minify --flatten --raw -o jsonpath='{.clusters[0].cluster.server}')
ca=$(kubectl config view --minify --flatten --raw -o jsonpath='{.clusters[0].cluster.certificate-authority-data}')
if [ -z "$token" ] || [ -z "$server" ]; then
  printf '%s\\n' 'kubectl gave no token or no server address.' >&2
  exit 1
fi
printf '%s\\n' 'apiVersion: v1' 'kind: Config' 'clusters:' '- name: torexploy' '  cluster:' "    server: $server"
if [ -n "$ca" ]; then printf '%s\\n' "    certificate-authority-data: $ca"; fi
printf '%s\\n' 'contexts:' '- name: torexploy' '  context:' '    cluster: torexploy' '    user: torexploy' 'current-context: torexploy' 'users:' '- name: torexploy' '  user:' "    token: $token"
)
`;

/** Takes that account away again; its token Secret goes with it. */
export const KUBE_REVOKE_COMMAND = 'kubectl delete clusterrolebinding torexploy; kubectl -n kube-system delete serviceaccount torexploy';
