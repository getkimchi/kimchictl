import { authHeaders, checkResponse, fetchWithTimeout, resolveEndpoint } from "./http.js"
import { verifyApiKey } from "./keys.js"
import { RemoteAuthError, RemoteNetworkError } from "./types.js"
import type { WorkspaceCommandOptions } from "./workspaces.js"

const LIST_SNAPSHOTS_PAGE_LIMIT = 200
const LIST_SNAPSHOTS_PAGE_HARD_CAP = 10

export type WorkspaceBackupStatus = "unspecified" | "creating" | "ready" | "failed"

/** User-facing representation of an operator-backed workspace volume snapshot. */
export interface WorkspaceBackup {
	id: string
	workspaceId: string
	status: WorkspaceBackupStatus
	createdAt?: Date
	snapshotAt?: Date
	failureReason?: string
}

async function resolveOrgId(apiKey: string, options?: WorkspaceCommandOptions): Promise<string> {
	return options?.orgId ?? options?.organizationId ?? (await verifyApiKey(apiKey, options)).organizationId
}

/** List the source workspace's snapshots newest-first, following every cursor page. */
export async function listWorkspaceSnapshots(
	apiKey: string,
	workspaceId: string,
	options?: WorkspaceCommandOptions,
): Promise<WorkspaceBackup[]> {
	const fetchImpl = options?.fetch ?? globalThis.fetch
	const endpoint = resolveEndpoint(options)

	try {
		const orgId = await resolveOrgId(apiKey, options)
		const results: WorkspaceBackup[] = []
		const seenCursors = new Set<string>()
		let cursor = ""

		for (let page = 0; page < LIST_SNAPSHOTS_PAGE_HARD_CAP; page++) {
			const params = new URLSearchParams()
			params.set("page.limit", String(LIST_SNAPSHOTS_PAGE_LIMIT))
			if (cursor) params.set("page.cursor", cursor)

			const url =
				endpoint +
				"/ai-optimizer/v1beta/organizations/" +
				encodeURIComponent(orgId) +
				"/workspaces/" +
				encodeURIComponent(workspaceId) +
				"/snapshots?" +
				params.toString()
			const resp = await fetchWithTimeout(
				url,
				{ method: "GET", headers: authHeaders(apiKey, orgId, { Accept: "application/json" }) },
				fetchImpl,
				30_000,
				options?.signal,
			)

			// The backup operator is not deployed everywhere. As in the console,
			// only the initial 404 means unavailable/empty; later-page 404s are real.
			if (page === 0 && resp.status === 404) return []
			await checkResponse(resp, url)

			const data: unknown = await resp.json().catch(() => undefined)
			if (typeof data !== "object" || data === null) {
				throw new RemoteNetworkError("Unexpected response shape from " + endpoint)
			}
			const items = (data as { items?: unknown }).items
			if (!Array.isArray(items)) {
				throw new RemoteNetworkError("Missing items array in list-workspace-snapshots response from " + endpoint)
			}

			for (const item of items) results.push(mapWorkspaceBackup(item, workspaceId, endpoint))

			const nextCursor = (data as { nextPageCursor?: unknown }).nextPageCursor
			if (nextCursor === undefined || nextCursor === "") return results
			if (typeof nextCursor !== "string") {
				throw new RemoteNetworkError("Invalid nextPageCursor in list-workspace-snapshots response from " + endpoint)
			}
			if (seenCursors.has(nextCursor)) {
				throw new RemoteNetworkError("Repeated nextPageCursor in list-workspace-snapshots response from " + endpoint)
			}
			seenCursors.add(nextCursor)
			cursor = nextCursor
		}

		throw new RemoteNetworkError("Workspace snapshot pagination exceeded " + LIST_SNAPSHOTS_PAGE_HARD_CAP + " pages")
	} catch (err) {
		if (err instanceof RemoteAuthError || err instanceof RemoteNetworkError) throw err
		throw new RemoteNetworkError(err instanceof Error ? err.message : String(err))
	}
}

function mapWorkspaceBackup(raw: unknown, requestedWorkspaceId: string, endpoint: string): WorkspaceBackup {
	if (typeof raw !== "object" || raw === null) {
		throw new RemoteNetworkError("Invalid workspace snapshot entry in response from " + endpoint)
	}
	const r = raw as Record<string, unknown>
	if (typeof r.id !== "string" || r.id.length === 0) {
		throw new RemoteNetworkError("Missing workspace snapshot id in response from " + endpoint)
	}

	return {
		id: r.id,
		workspaceId: typeof r.workspaceId === "string" ? r.workspaceId : requestedWorkspaceId,
		status: mapWorkspaceBackupStatus(r.status),
		createdAt: mapTimestamp(r.createTime),
		snapshotAt: mapTimestamp(r.snapshotTime),
		failureReason: typeof r.failureReason === "string" ? r.failureReason : undefined,
	}
}

function mapTimestamp(raw: unknown): Date | undefined {
	if (typeof raw !== "string") return undefined
	const parsed = new Date(raw)
	return Number.isNaN(parsed.getTime()) ? undefined : parsed
}

function mapWorkspaceBackupStatus(raw: unknown): WorkspaceBackupStatus {
	switch (raw) {
		case "STATUS_CREATING":
			return "creating"
		case "STATUS_READY":
			return "ready"
		case "STATUS_FAILED":
			return "failed"
		default:
			return "unspecified"
	}
}
