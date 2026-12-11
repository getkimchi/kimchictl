import { describe, expect, it } from "vitest"
import { jsonResponse, stubFetch } from "../test-support.js"
import { deleteWorkspaceTemplate, getWorkspaceTemplate, updateWorkspaceTemplate } from "./templates.js"

const BASE = "https://api.example.test"
const TEMPLATE_ID = "aaaa1111-2222-3333-4444-555555555555"
const SPEC = {
	resources: { cpu: "2", memory: "4Gi", pvcSize: "20Gi" },
	dependencies: ["jq", "node@22"],
	egressPolicy: {
		denyByDefault: false,
		allowed: ["*.github.com"],
		denied: ["example.com:443"],
	},
	initScript: "echo hi",
	files: { ".config/example.json": '{"enabled":true}' },
	archiveRetention: "720h",
}
const TEMPLATE_JSON = {
	id: TEMPLATE_ID,
	organizationId: "org-1",
	name: "rust",
	description: "Rust workspace",
	spec: SPEC,
	createdBy: "user-1",
	updatedBy: "user-1",
	createTime: "2026-01-01T00:00:00Z",
	updateTime: "2026-01-02T00:00:00Z",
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

function expectTemplateUrl(call: ApiCall | undefined): void {
	expect(call?.url).toBe(`${BASE}/ai-optimizer/v1beta/organizations/org-1/workspace-templates/${TEMPLATE_ID}`)
	expect(call?.headers.get("Authorization")).toBe("Bearer key-1")
	expect(call?.headers.get("X-CastAi-Organization-Id")).toBe("org-1")
}

describe("workspace template update", () => {
	it("sends the complete editable replacement, including an explicit empty description", async () => {
		const calls: ApiCall[] = []
		const fetch = fetchReturning(() => jsonResponse(TEMPLATE_JSON), calls)
		const input = { name: "rust", description: "", spec: SPEC }

		const updated = await updateWorkspaceTemplate("key-1", TEMPLATE_ID, input, {
			endpoint: BASE,
			orgId: "org-1",
			fetch,
		})

		expect(calls).toHaveLength(1)
		expect(calls[0]?.method).toBe("PATCH")
		expect(calls[0]?.headers.get("Content-Type")).toBe("application/json")
		expect(calls[0]?.body).toEqual(input)
		expectTemplateUrl(calls[0])
		expect(updated.spec).toEqual(SPEC)
		expect(updated.updateTime).toEqual(new Date("2026-01-02T00:00:00Z"))
	})

	it("propagates API failures", async () => {
		const fetch = fetchReturning(() => jsonResponse({ message: "read only" }, 403), [])

		await expect(
			updateWorkspaceTemplate("key-1", TEMPLATE_ID, { description: "nope" }, { endpoint: BASE, orgId: "org-1", fetch }),
		).rejects.toThrow()
	})
})

describe("workspace template response mapping", () => {
	it("retains every current TemplateSpec field", async () => {
		const calls: ApiCall[] = []
		const fetch = fetchReturning(() => jsonResponse(TEMPLATE_JSON), calls)

		const template = await getWorkspaceTemplate("key-1", TEMPLATE_ID, { endpoint: BASE, orgId: "org-1", fetch })

		expect(template.spec).toEqual(SPEC)
		expectTemplateUrl(calls[0])
	})
})

describe("workspace template deletion", () => {
	it("accepts an empty successful response", async () => {
		const calls: ApiCall[] = []
		const fetch = fetchReturning(() => new Response(null, { status: 200 }), calls)

		await expect(
			deleteWorkspaceTemplate("key-1", TEMPLATE_ID, { endpoint: BASE, orgId: "org-1", fetch }),
		).resolves.toBeUndefined()

		expect(calls).toHaveLength(1)
		expect(calls[0]?.method).toBe("DELETE")
		expect(calls[0]?.body).toBeUndefined()
		expectTemplateUrl(calls[0])
	})

	it("propagates API failures", async () => {
		const fetch = fetchReturning(() => jsonResponse({ message: "still in use" }, 409), [])

		await expect(
			deleteWorkspaceTemplate("key-1", TEMPLATE_ID, { endpoint: BASE, orgId: "org-1", fetch }),
		).rejects.toThrow()
	})
})
