// Where a sandbox runs: which pool, pod and node.
//
// OpenSandbox's API does not say. Kubernetes does: Fast Sandbox keeps a
// record per sandbox that names the pod holding it, and the pod names its
// node. This reads those through a local, read-only `kubectl proxy`, which
// `mise run opensandbox:forward` starts. The app holds no Kubernetes
// credentials.
//
// A Firecracker sandbox has no pod of its own. It is a microVM inside a
// "fastlet" pod, which holds several sandboxes, so sandboxes share a pod.

const NAMESPACE = "opensandbox-dataplane";

export interface Placement {
	pool?: string;
	/** The fastlet pod the microVM runs in. */
	pod?: string;
	podIp?: string;
	node?: string;
	instanceType?: string;
	zone?: string;
	nodeGroup?: string;
	/** on-demand or spot. */
	capacity?: string;
	nodeOs?: string;
	/** State of the microVM itself, as Fast Sandbox reports it. */
	runtime?: string;
	/** Goes up by one at every resume; old addresses of the sandbox stop working. */
	routeGeneration?: number;
	/** Template or snapshot the sandbox was started from. */
	image?: string;
	/** Set when some or all of the above could not be read, with the reason. */
	note?: string;
}

async function get(base: string, path: string): Promise<any | null> {
	const response = await fetch(`${base}${path}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5000) });
	if (response.status === 404) return null;
	if (!response.ok) throw new Error(`Kubernetes answered ${response.status} for ${path}`);
	return response.json();
}

export async function placementOf(sandboxId: string, kubeUrl: string): Promise<Placement> {
	const base = kubeUrl.replace(/\/$/, "");
	try {
		const record = await get(base, `/apis/sandbox.fast.io/v1alpha2/namespaces/${NAMESPACE}/sandboxes/${sandboxId}`);
		if (!record) return { note: "Kubernetes has no record of this sandbox. It may have been deleted." };
		const placement: Placement = {
			pool: record.spec?.poolRef,
			image: record.spec?.image,
			runtime: record.status?.runtime?.state,
			routeGeneration: record.status?.dataPlane?.routeGeneration,
			pod: record.status?.placement?.fastletName,
		};
		// A paused sandbox has given its place back: no pod until it resumes.
		if (!placement.pod) return { ...placement, note: "Not placed on a pod now (a paused sandbox holds none)." };

		const pod = await get(base, `/api/v1/namespaces/${NAMESPACE}/pods/${placement.pod}`);
		if (!pod) return { ...placement, note: `Pod ${placement.pod} no longer exists.` };
		placement.podIp = pod.status?.podIP;
		placement.node = pod.spec?.nodeName;
		if (!placement.node) return placement;

		const node = await get(base, `/api/v1/nodes/${placement.node}`);
		const labels: Record<string, string> = node?.metadata?.labels ?? {};
		placement.instanceType = labels["node.kubernetes.io/instance-type"];
		placement.zone = labels["topology.kubernetes.io/zone"];
		placement.nodeGroup = labels["eks.amazonaws.com/nodegroup"] ?? labels["karpenter.sh/nodepool"];
		placement.capacity = (labels["eks.amazonaws.com/capacityType"] ?? labels["karpenter.sh/capacity-type"])?.toLowerCase().replace("_", "-");
		placement.nodeOs = node?.status?.nodeInfo?.osImage;
		return placement;
	} catch (e) {
		const message = e instanceof Error ? e.message : String(e);
		return { note: `Cannot read Kubernetes at ${base} (${message}). It is served by: mise run opensandbox:forward <cluster>` };
	}
}
