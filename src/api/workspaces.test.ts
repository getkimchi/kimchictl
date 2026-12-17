import { describe, expect, it } from "vitest"
import { jsonResponse, stubFetch } from "../test-support.js"
import { type UpdateWorkspaceInput, updateWorkspace } from "./workspaces.js"

const BASE = "https://api.example.test"
const WORKSPACE_ID = "11111111-2222-3333-4444-555555555555"
const WORKSPACE_JSON = {
	id: WORKSPACE_ID,
	description: "api work",
	status: "ACTIVE",
	createTime: "2026-01-01T00:00:00Z",
	uri: "bright-oak-otter.remote.kimchi.dev",
	cluster: "krep-us",
	clientType: "harness",
	spec: { resources: { cpu: "750m", memory: "2Gi", pvcSize: "30Gi" } },
}

interface ApiCall {
	url: string
	method: string
	headers: Headers
	body?: unknown
}

function fetchReturning(response: () => Response, calls: ApiCall[]): typeof globalThis.fetch {
	return stubFetch(async (url, init) => {
		const rawBody = init?.body
		calls.push({
			url,
			method: init?.method ?? "GET",
			headers: new Headers(init?.headers),
			...(typeof rawBody === "string" ? { body: JSON.parse(rawBody) as unknown } : {}),
		})
		return response()
	})
}

function expectWorkspaceUrl(call: ApiCall | undefined): void {
	expect(call?.url).toBe(`${BASE}/ai-optimizer/v1beta/organizations/org-1/workspaces/${WORKSPACE_ID}`)
	expect(call?.headers.get("Authorization")).toBe("Bearer key-1")
	expect(call?.headers.get("X-CastAi-Organization-Id")).toBe("org-1")
}

describe("workspace update", () => {
	it("sends every mutable field in the UpdateWorkspaceRequest shape", async () => {
		const calls: ApiCall[] = []
		const fetch = fetchReturning(() => jsonResponse(WORKSPACE_JSON), calls)
		const input: UpdateWorkspaceInput = {
			cpu: "750m",
			memory: "2Gi",
			pvcSize: "30Gi",
			secretReferences: {
				secrets: {
					mappings: { GITHUB_TOKEN: "55555555-5555-5555-5555-555555555555" },
				},
			},
			egressPolicy: {
				denyByDefault: true,
				allowed: ["api.github.com", "*.example.com:443"],
				denied: ["telemetry.example.com"],
			},
			idleTimeout: "7200s",
			reboot: true,
		}

		const updated = await updateWorkspace("key-1", WORKSPACE_ID, input, {
			endpoint: BASE,
			orgId: "org-1",
			fetch,
		})

		expect(calls).toHaveLength(1)
		expect(calls[0]?.method).toBe("PATCH")
		expect(calls[0]?.headers.get("Content-Type")).toBe("application/json")
		expect(calls[0]?.body).toEqual({ organizationId: "org-1", id: WORKSPACE_ID, ...input })
		expectWorkspaceUrl(calls[0])
		expect(updated.alias).toBe("bright-oak-otter")
		expect(updated.cpuMillicores).toBe(750)
		expect(updated.ramBytes).toBe(2 * 1024 ** 3)
		expect(updated.pvcSizeBytes).toBe(30 * 1024 ** 3)
	})

	it("keeps omitted fields unchanged and preserves explicit false and clear values", async () => {
		const calls: ApiCall[] = []
		const fetch = fetchReturning(() => jsonResponse(WORKSPACE_JSON), calls)

		await updateWorkspace(
			"key-1",
			WORKSPACE_ID,
			{ secretReferences: { noSecrets: {} }, reboot: false },
			{ endpoint: BASE, orgId: "org-1", fetch },
		)

		expect(calls[0]?.body).toEqual({
			organizationId: "org-1",
			id: WORKSPACE_ID,
			secretReferences: { noSecrets: {} },
			reboot: false,
		})
	})

	it("propagates API failures", async () => {
		const fetch = fetchReturning(() => jsonResponse({ message: "workspace is not suspended" }, 400), [])

		await expect(
			updateWorkspace("key-1", WORKSPACE_ID, { cpu: "2" }, { endpoint: BASE, orgId: "org-1", fetch }),
		).rejects.toThrow("workspace is not suspended")
	})
})
