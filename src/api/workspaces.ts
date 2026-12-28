import { authHeaders, checkResponse, fetchWithTimeout, resolveEndpoint } from "./http.js"
import { verifyApiKey } from "./keys.js"
import { byteQuantityToBytes, cpuQuantityToMillicores } from "./resources.js"
import type { ApiOptions } from "./types.js"
import { RemoteAuthError, RemoteNetworkError } from "./types.js"

/**
 * Workspace client — mirrors the harness's (kimchi-dev:src/sandbox/cloud)
 * calls against the same control-plane API, plus kap's server-named create.
 *
 * The control plane addresses workspaces by UUID id; users type the alias
 * (first DNS label of the URI). api/resolver.ts maps between them.
 */

const HARNESS_CLIENT_TYPE = "harness" // matches kimchi-dev:src/sandbox/constants.ts
const LIST_WORKSPACES_PAGE_LIMIT = 200
const LIST_WORKSPACES_PAGE_HARD_CAP = 10

export type WorkspaceStatus = "active" | "initializing" | "suspended" | "deleting" | "terminated"

export interface WorkspaceResourceQuantities {
	/** CPU request as a Kubernetes quantity string, e.g. "500m", "2". */
	cpu?: string
	/** Memory request as a Kubernetes quantity string, e.g. "1Gi", "512Mi". */
	memory?: string
	/** PVC size as a Kubernetes quantity string, e.g. "20Gi". */
	pvcSize?: string
}

export interface Workspace {
	/** Server id — also the command-line identifier (`workspace get <id>`, `ssh <id>`). */
	id: string
	/** First DNS label of the URI — the workspace/SSH alias (NOT the server id). */
	alias: string
	/** Human-readable description; the list table prefers non-blank values as its display name. */
	description: string
	status: WorkspaceStatus
	uri?: string
	host?: string
	createdAt: Date
	/** Control-plane cluster (e.g. krep-us). */
	cluster: string
	/** Client that owns the workspace (e.g. harness). */
	clientType: string
	/** Template the workspace was created from, when set. */
	templateName: string
	templateId?: string
	/** Raw provisioned sizes retained for backup restoration. */
	resources?: WorkspaceResourceQuantities
	/** Protobuf JSON duration; "0s" disables automatic hibernation. */
	idleTimeout?: string
	secretReferences?: WorkspaceSecretReferences
	cpuMillicores?: number
	ramBytes?: number
	pvcSizeBytes?: number
}

export interface WorkspaceCommandOptions extends ApiOptions {
	/** Pre-resolved organization id — skips the verifyKey round-trip. */
	orgId?: string
}

async function resolveOrgId(apiKey: string, options?: WorkspaceCommandOptions): Promise<string> {
	return options?.orgId ?? options?.organizationId ?? (await verifyApiKey(apiKey, options)).organizationId
}

export interface ListWorkspacesOptions extends WorkspaceCommandOptions {
	/**
	 * Server-side filter: only workspaces created by this user id (the
	 * verifyKey `userId`). Empty/undefined lists every workspace the
	 * credential can see.
	 */
	creatorId?: string
}

export async function listWorkspaces(apiKey: string, options?: ListWorkspacesOptions): Promise<Workspace[]> {
	const fetchImpl = options?.fetch ?? globalThis.fetch
	const endpoint = resolveEndpoint(options)

	try {
		const orgId = await resolveOrgId(apiKey, options)

		const results: Workspace[] = []
		let cursor = ""

		for (let page = 0; page < LIST_WORKSPACES_PAGE_HARD_CAP; page++) {
			const params = new URLSearchParams()
			params.set("page.limit", String(LIST_WORKSPACES_PAGE_LIMIT))
			if (options?.creatorId) params.set("creatorId", options.creatorId)
			if (cursor) params.set("page.cursor", cursor)

			const url = `${endpoint}/ai-optimizer/v1beta/organizations/${encodeURIComponent(orgId)}/workspaces?${params.toString()}`
			const resp = await fetchWithTimeout(
				url,
				{ method: "GET", headers: authHeaders(apiKey, orgId, { Accept: "application/json" }) },
				fetchImpl,
				30_000,
				options?.signal,
			)

			await checkResponse(resp, url)

			const data: unknown = await resp.json().catch(() => undefined)
			if (typeof data !== "object" || data === null) {
				throw new RemoteNetworkError(`Unexpected response shape from ${endpoint}`)
			}
			const items = (data as { items?: unknown }).items
			if (!Array.isArray(items)) {
				throw new RemoteNetworkError(`Missing items array in list-workspaces response from ${endpoint}`)
			}

			for (const item of items) {
				results.push(mapWorkspace(item, endpoint))
			}

			const nextCursor = (data as { nextPageCursor?: unknown }).nextPageCursor
			if (typeof nextCursor !== "string" || nextCursor.length === 0) {
				return results
			}
			cursor = nextCursor
		}

		return results
	} catch (err) {
		if (err instanceof RemoteAuthError || err instanceof RemoteNetworkError) {
			throw err
		}
		throw new RemoteNetworkError(err instanceof Error ? err.message : String(err))
	}
}

export async function getWorkspace(apiKey: string, id: string, options?: WorkspaceCommandOptions): Promise<Workspace> {
	const fetchImpl = options?.fetch ?? globalThis.fetch
	const endpoint = resolveEndpoint(options)
	const orgId = await resolveOrgId(apiKey, options)

	const url = `${endpoint}/ai-optimizer/v1beta/organizations/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(id)}`
	const resp = await fetchWithTimeout(
		url,
		{ method: "GET", headers: authHeaders(apiKey, orgId) },
		fetchImpl,
		30_000,
		options?.signal,
	)
	await checkResponse(resp, url)

	const data: unknown = await resp.json().catch(() => undefined)
	return mapWorkspace(data, endpoint)
}

/**
 * Create-time workspace parameters (mirrors the WorkspaceSpec proto).
 * Ordinary creation sets either template fields or explicit spec parameters.
 * Backup restoration may combine templateId with snapshotId/secretMappings.
 */
export interface CreateWorkspaceSpec {
	resources?: WorkspaceResourceQuantities
	/** CLI tools to install at boot, e.g. ["jq", "node@22"]. */
	dependencies?: string[]
	egressPolicy?: {
		denyByDefault?: boolean
		allowed?: string[]
		denied?: string[]
	}
	/** Shell script executed at boot after dependency installation. */
	initScript?: string
	/** Volume snapshot used to initialize a restored workspace. */
	snapshotId?: string
	/** Secret environment mappings used during backup restoration. */
	secretMappings?: Record<string, string>
}

export interface CreateWorkspaceOptions extends WorkspaceCommandOptions {
	description?: string
	templateName?: string
	templateId?: string
	clientType?: string
	idleTimeout?: string
	spec?: CreateWorkspaceSpec
}

/**
 * Create a workspace. Server generates the alias (like kap) — there is no
 * client-side name input. Ordinary creation sets either template fields
 * (templateName or templateId) or explicit spec parameters, never both;
 * restore may combine templateId with snapshotId and secretMappings.
 * Returns the created workspace
 * (status likely "initializing"; callers may poll getWorkspace until
 * "active").
 */
export async function createWorkspace(apiKey: string, options: CreateWorkspaceOptions): Promise<Workspace> {
	const fetchImpl = options?.fetch ?? globalThis.fetch
	const endpoint = resolveEndpoint(options)
	const orgId = await resolveOrgId(apiKey, options)

	// Build the request body — the Workspace message (gRPC-gateway body: "workspace").
	// gRPC-gateway maps proto field names to camelCase JSON keys.
	const body: Record<string, unknown> = {
		clientType: options.clientType || HARNESS_CLIENT_TYPE,
	}
	if (options.description) body.description = options.description
	if (options.templateName) body.templateName = options.templateName
	if (options.templateId) body.templateId = options.templateId
	if (options.idleTimeout !== undefined) body.idleTimeout = options.idleTimeout

	const spec = options.spec
	if (spec) {
		const specBody: Record<string, unknown> = {}
		if (spec.resources) {
			const res: Record<string, string> = {}
			if (spec.resources.cpu) res.cpu = spec.resources.cpu
			if (spec.resources.memory) res.memory = spec.resources.memory
			if (spec.resources.pvcSize) res.pvcSize = spec.resources.pvcSize
			if (Object.keys(res).length > 0) specBody.resources = res
		}
		if (spec.dependencies && spec.dependencies.length > 0) specBody.dependencies = spec.dependencies
		if (spec.egressPolicy) {
			const eg: Record<string, unknown> = {}
			if (spec.egressPolicy.denyByDefault !== undefined) eg.denyByDefault = spec.egressPolicy.denyByDefault
			if (spec.egressPolicy.allowed && spec.egressPolicy.allowed.length > 0) eg.allowed = spec.egressPolicy.allowed
			if (spec.egressPolicy.denied && spec.egressPolicy.denied.length > 0) eg.denied = spec.egressPolicy.denied
			if (Object.keys(eg).length > 0) specBody.egressPolicy = eg
		}
		if (spec.initScript) specBody.initScript = spec.initScript
		if (spec.snapshotId) specBody.snapshotId = spec.snapshotId
		if (spec.secretMappings !== undefined) specBody.secretMappings = { ...spec.secretMappings }
		if (Object.keys(specBody).length > 0) body.spec = specBody
	}

	const url = `${endpoint}/ai-optimizer/v1beta/organizations/${encodeURIComponent(orgId)}/workspaces`
	const resp = await fetchWithTimeout(
		url,
		{
			method: "POST",
			headers: authHeaders(apiKey, orgId, { "Content-Type": "application/json" }),
			body: JSON.stringify(body),
		},
		fetchImpl,
		30_000,
		options?.signal,
	)
	await checkResponse(resp, url)

	const data: unknown = await resp.json().catch(() => undefined)
	return mapWorkspace(data, endpoint)
}

export type WorkspaceSecretReferences =
	| { noSecrets: Record<string, never> }
	| { secrets: { mappings: Record<string, string> } }

/** Mutable workspace configuration accepted by the PATCH endpoint. Omitted fields stay unchanged. */
export interface UpdateWorkspaceInput {
	cpu?: string
	memory?: string
	pvcSize?: string
	secretReferences?: WorkspaceSecretReferences
	egressPolicy?: {
		denyByDefault?: boolean
		allowed?: string[]
		denied?: string[]
	}
	/** Protobuf JSON duration, for example "7200s". "0s" disables automatic hibernation. */
	idleTimeout?: string
	/** Required when changing an ACTIVE workspace; also valid as the only requested operation. */
	reboot?: boolean
}

export async function updateWorkspace(
	apiKey: string,
	id: string,
	input: UpdateWorkspaceInput,
	options?: WorkspaceCommandOptions,
): Promise<Workspace> {
	const fetchImpl = options?.fetch ?? globalThis.fetch
	const endpoint = resolveEndpoint(options)
	const orgId = await resolveOrgId(apiKey, options)

	// UpdateWorkspaceRequest uses body: "*", so its OpenAPI schema requires the
	// path identifiers in the JSON body too. The gateway overwrites both from the
	// URL; sending them keeps the request compatible with generated clients.
	const body: Record<string, unknown> = { organizationId: orgId, id }
	if (input.cpu !== undefined) body.cpu = input.cpu
	if (input.memory !== undefined) body.memory = input.memory
	if (input.pvcSize !== undefined) body.pvcSize = input.pvcSize
	if (input.secretReferences !== undefined) body.secretReferences = input.secretReferences
	if (input.egressPolicy !== undefined) body.egressPolicy = input.egressPolicy
	if (input.idleTimeout !== undefined) body.idleTimeout = input.idleTimeout
	if (input.reboot !== undefined) body.reboot = input.reboot

	const url = `${endpoint}/ai-optimizer/v1beta/organizations/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(id)}`
	const resp = await fetchWithTimeout(
		url,
		{
			method: "PATCH",
			headers: authHeaders(apiKey, orgId, { "Content-Type": "application/json" }),
			body: JSON.stringify(body),
		},
		fetchImpl,
		30_000,
		options?.signal,
	)
	await checkResponse(resp, url)

	const data: unknown = await resp.json().catch(() => undefined)
	return mapWorkspace(data, endpoint)
}

export async function deleteWorkspace(apiKey: string, id: string, options?: WorkspaceCommandOptions): Promise<void> {
	const fetchImpl = options?.fetch ?? globalThis.fetch
	const endpoint = resolveEndpoint(options)
	const orgId = await resolveOrgId(apiKey, options)

	const url = `${endpoint}/ai-optimizer/v1beta/organizations/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(id)}`
	const resp = await fetchWithTimeout(
		url,
		{ method: "DELETE", headers: authHeaders(apiKey, orgId) },
		fetchImpl,
		30_000,
		options?.signal,
	)
	await checkResponse(resp, url)
}

export function mapWorkspace(raw: unknown, endpoint: string): Workspace {
	if (typeof raw !== "object" || raw === null) {
		throw new RemoteNetworkError(`Invalid workspace entry in response from ${endpoint}`)
	}
	const r = raw as Record<string, unknown>

	const id = typeof r.id === "string" && r.id.length > 0 ? r.id : undefined
	if (!id) {
		throw new RemoteNetworkError(`Missing workspace id in response from ${endpoint}`)
	}

	const uri = typeof r.uri === "string" && r.uri.length > 0 ? r.uri : undefined
	const alias = uri?.split(".")[0] || id

	let createdAt: Date | undefined
	if (typeof r.createTime === "string") {
		const parsed = new Date(r.createTime)
		if (!Number.isNaN(parsed.getTime())) createdAt = parsed
	}

	let host: string | undefined
	if (uri) {
		try {
			host = new URL(uri.includes("://") ? uri : `wss://${uri}`).hostname
		} catch {
			host = undefined // tolerate URIs URL can't parse — host is display-only here
		}
	}

	// Provisioned sizes arrive nested under spec.resources as Kubernetes
	// quantity strings ("200m", "512Mi", "10Gi").
	const spec = typeof r.spec === "object" && r.spec !== null ? (r.spec as Record<string, unknown>) : undefined
	const res =
		spec && typeof spec.resources === "object" && spec.resources !== null
			? (spec.resources as Record<string, unknown>)
			: undefined
	const resources: WorkspaceResourceQuantities | undefined = res
		? {
				cpu: typeof res.cpu === "string" ? res.cpu : undefined,
				memory: typeof res.memory === "string" ? res.memory : undefined,
				pvcSize: typeof res.pvcSize === "string" ? res.pvcSize : undefined,
			}
		: undefined
	const secretReferences = mapWorkspaceSecretReferences(r.secretReferences)

	return {
		id,
		alias,
		description: typeof r.description === "string" ? r.description : "",
		status: mapWorkspaceStatus(r.status),
		uri,
		host,
		createdAt: createdAt ?? new Date(0),
		cluster: typeof r.cluster === "string" ? r.cluster : "",
		clientType: typeof r.clientType === "string" ? r.clientType : "",
		templateName: typeof r.templateName === "string" ? r.templateName : "",
		templateId: typeof r.templateId === "string" ? r.templateId : undefined,
		resources,
		idleTimeout: typeof r.idleTimeout === "string" ? r.idleTimeout : undefined,
		secretReferences,
		cpuMillicores: cpuQuantityToMillicores(res?.cpu),
		ramBytes: byteQuantityToBytes(res?.memory),
		pvcSizeBytes: byteQuantityToBytes(res?.pvcSize),
	}
}

function mapWorkspaceSecretReferences(raw: unknown): WorkspaceSecretReferences | undefined {
	if (typeof raw !== "object" || raw === null) return undefined
	const refs = raw as Record<string, unknown>
	if (typeof refs.noSecrets === "object" && refs.noSecrets !== null) return { noSecrets: {} }
	if (typeof refs.secrets !== "object" || refs.secrets === null) return undefined
	const mappings = (refs.secrets as Record<string, unknown>).mappings
	if (typeof mappings !== "object" || mappings === null || Array.isArray(mappings)) return undefined
	return {
		secrets: {
			mappings: Object.fromEntries(
				Object.entries(mappings).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
			),
		},
	}
}

function mapWorkspaceStatus(raw: unknown): WorkspaceStatus {
	switch (raw) {
		case "ACTIVE":
			return "active"
		case "INITIALIZING":
			return "initializing"
		case "SUSPENDED":
			return "suspended"
		case "DELETING":
			return "deleting"
		case "TERMINATED":
			return "terminated"
		default:
			// Unknown statuses read as terminated, not "idle": dead workspaces
			// are the dominant unknown the API reports.
			return "terminated"
	}
}
