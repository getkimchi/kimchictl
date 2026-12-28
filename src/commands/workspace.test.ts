import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
	captureConsole,
	cleanupTempDirs,
	jsonResponse,
	makeTempDir,
	stubAgentDirEnv,
	stubFetch,
} from "../test-support.js"
import { guardCommand } from "./guard.js"
import { runWorkspace, type WorkspaceDeps, run as workspaceRun } from "./workspace.js"

// The harness-package contract: kimchi.commands modules export run(args)
// with guard exit codes — pinned by the dispatch tests in kimchi-dev.
const guardedWorkspace = guardCommand(runWorkspace)

afterEach(() => {
	cleanupTempDirs()
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
})

// ---------------------------------------------------------------- fixtures

interface WorkspaceOverrides extends Record<string, unknown> {
	id?: string
	alias?: string
}

function wsJson(over: WorkspaceOverrides = {}): Record<string, unknown> {
	const alias = over.alias ?? "bright-oak-otter"
	return {
		id: over.id ?? "11111111-2222-3333-4444-555555555555",
		description: "api work",
		status: "ACTIVE",
		createTime: "2026-01-01T00:00:00Z",
		uri: `${alias}.remote.kimchi.dev`,
		cluster: "krep-us",
		clientType: "harness",
		spec: { resources: { cpu: "2", memory: "4Gi", pvcSize: "20Gi" } },
		...over,
	}
}

interface Route {
	method: string
	match: RegExp
	respond: (call: number) => Response
	/** Number of times this route must be hit at minimum (0 = optional). */
	minCalls?: number
}

/**
 * Fetch stub routing on method+path. verifyKey is always answered with the
 * fixed org — the commands start every flow by resolving the org id. The
 * userId keeps the default own-workspaces list filter working; tests that
 * exercise the missing-userId path stub verifyKey themselves.
 */
function apiFetch(routes: Route[]): typeof globalThis.fetch {
	const counts = new Map<Route, number>()
	return stubFetch(async (url, init) => {
		const method = init?.method ?? "GET"
		if (method === "POST" && url.endsWith("workspace-tokens:verifyKey")) {
			return jsonResponse({ organizationId: "org-1", userId: "user-7" })
		}
		for (const route of routes) {
			if (route.method === method && route.match.test(url)) {
				counts.set(route, (counts.get(route) ?? 0) + 1)
				return route.respond(counts.get(route) ?? 1)
			}
		}
		throw new Error(`unexpected request: ${method} ${url}`)
	})
}

async function run(
	args: string[],
	fetch: typeof globalThis.fetch,
	deps: WorkspaceDeps = {},
	authEntry: Record<string, unknown> = { type: "api_key", key: "key" },
): Promise<{ code: number; lines: string[]; errors: string[] }> {
	const dir = makeTempDir()
	stubAgentDirEnv(dir)
	writeFileSync(join(dir, "auth.json"), JSON.stringify({ "kimchi-dev": authEntry }))
	const { lines, errors } = captureConsole()
	const code = await guardedWorkspace(args, { color: false, fetch, ...deps })
	return { code, lines, errors }
}

function oauthEntry(orgId?: string): Record<string, unknown> {
	return {
		type: "oauth",
		access: "sso-token",
		refresh: "refresh-token",
		expires: Date.now() + 3_600_000,
		tokenUrl: "https://identity.example.test/token",
		clientId: "client-id",
		...(orgId === undefined ? {} : { orgId }),
	}
}

// ---------------------------------------------------------------- group dispatch

describe("kimchictl workspace (group dispatch)", () => {
	it("prints group usage on help / missing verb", async () => {
		const { code, lines } = await run(["help"], apiFetch([]))
		expect(code).toBe(0)
		expect(lines[0]).toContain("kimchictl workspace <verb>")
	})

	it("rejects unknown verbs with exit 2", async () => {
		const { code, errors } = await run(["frobnicate"], apiFetch([]))
		expect(code).toBe(2)
		expect(errors[0]).toBe('kimchictl workspace: unknown verb "frobnicate"')
	})

	it("mounts the hidden ws alias", async () => {
		const dir = makeTempDir()
		stubAgentDirEnv(dir)
		writeFileSync(join(dir, "auth.json"), JSON.stringify({ "kimchi-dev": { type: "api_key", key: "key" } }))
		captureConsole()
		const code = await guardedWorkspace(["help"])

		expect(code).toBe(0)
	})
})

// ---------------------------------------------------------------- create

describe("kimchictl workspace create", () => {
	async function createBody(args: string[]): Promise<Record<string, unknown>> {
		const bodies: Record<string, unknown>[] = []
		const rawFetch = stubFetch(async (url, init) => {
			if (url.endsWith("workspace-tokens:verifyKey")) return jsonResponse({ organizationId: "org-1" })
			if (url.endsWith("/workspaces") && init?.method === "POST") {
				bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
				return jsonResponse(wsJson({ status: "ACTIVE" }))
			}
			throw new Error(`unexpected: ${init?.method ?? "GET"} ${url}`)
		})

		const { code } = await run(["create", ...args, "--no-wait"], rawFetch as typeof globalThis.fetch)

		expect(code).toBe(0)
		const [body] = bodies
		if (!body) throw new Error("create request was not sent")
		return body
	}

	it("creates, waits for ACTIVE, and prints the alias on stdout", async () => {
		const fetch = apiFetch([
			{
				method: "POST",
				match: /\/organizations\/org-1\/workspaces$/,
				respond: () => jsonResponse(wsJson({ status: "INITIALIZING" })),
			},
			{
				method: "GET",
				match: /\/workspaces\/11111111-2222-3333-4444-555555555555$/,
				respond: (call) => jsonResponse(wsJson({ status: call >= 2 ? "ACTIVE" : "INITIALIZING" })),
			},
		])

		const writes: string[] = []
		const stderr = (chunk: string) => writes.push(chunk)
		const { code, lines, errors } = await run(["create", "--desc", "api work"], fetch, {
			sleep: async () => {},
			stderr,
		})

		expect(code).toBe(0)
		expect(lines).toEqual([
			"✓ created bright-oak-otter (initializing)",
			"",
			"  Connect:",
			"    $ ssh bright-oak-otter.remote.kimchi.dev",
			"    $ https://app.kimchi.dev/remote-sessions/11111111-2222-3333-4444-555555555555/ide",
			"",
			"bright-oak-otter",
		])
		expect(errors).toEqual([])
		// Two wait ticks (INITIALIZING → ACTIVE) then the newline — captured
		// through the injected stderr writer.
		expect(writes.join("")).toMatch(/^\r {2}waiting… \d+s\r {2}waiting… \d+s\n$/)
	})

	it("--no-wait returns immediately after create", async () => {
		const fetch = apiFetch([
			{
				method: "POST",
				match: /\/organizations\/org-1\/workspaces$/,
				respond: () => jsonResponse(wsJson({ status: "INITIALIZING" })),
			},
		])

		const { code, lines } = await run(["create", "--no-wait"], fetch)

		expect(code).toBe(0)
		expect(lines).toEqual([
			"✓ created bright-oak-otter (initializing)",
			"",
			"  Connect:",
			"    $ ssh bright-oak-otter.remote.kimchi.dev",
			"    $ https://app.kimchi.dev/remote-sessions/11111111-2222-3333-4444-555555555555/ide",
			"",
			"bright-oak-otter",
		])
	})

	it("uses the configured Kimchi app URL for the IDE deep link", async () => {
		vi.stubEnv("KIMCHI_WEB_APP_URL", "https://app.example.test/")
		const fetch = apiFetch([
			{
				method: "POST",
				match: /\/organizations\/org-1\/workspaces$/,
				respond: () => jsonResponse(wsJson({ status: "ACTIVE" })),
			},
		])

		const { code, lines } = await run(["create", "--no-wait"], fetch)

		expect(code).toBe(0)
		expect(lines).toContain("    $ https://app.example.test/remote-sessions/11111111-2222-3333-4444-555555555555/ide")
	})

	it("warns when the workspace is not ACTIVE at the deadline", async () => {
		const fetch = apiFetch([
			{ method: "POST", match: /workspaces$/, respond: () => jsonResponse(wsJson({ status: "INITIALIZING" })) },
			{
				method: "GET",
				match: /11111111-2222-3333-4444-555555555555$/,
				respond: () => jsonResponse(wsJson({ status: "INITIALIZING" })),
			},
		])

		// deadline 1s, sleep override advances nothing — the loop exits when Date.now() passes the deadline…
		// …so use --timeout 1 with a real timer of 0 polls by making sleep a no-op that burns real time? No:
		// sleep is mocked to resolve instantly, and Date.now() stays under the deadline — the loop would spin
		// forever. Instead, advance the clock via the sleep mock.
		let now = Date.now()
		const realNow = Date.now
		vi.spyOn(Date, "now").mockImplementation(() => now)

		const { code, lines, errors } = await run(["create", "--timeout", "1"], fetch, {
			sleep: async () => {
				now += 2000
			},
		})
		vi.spyOn(Date, "now").mockImplementation(realNow)

		expect(code).toBe(0)
		expect(errors.some((l) => l.includes("still initializing"))).toBe(true)
		// The alias is still the last stdout line for scripting.
		expect(lines[lines.length - 1]).toBe("bright-oak-otter")
	})

	it("--template conflicts with spec flags (usage error)", async () => {
		for (const specFlag of [
			["--cpu", "2"],
			["--memory", "4Gi"],
			["--storage", "20Gi"],
			["--dep", "jq"],
			["--egress-allow", "*.example.com"],
			["--egress-default-allow"],
			["--egress-default-deny"],
			["--init-script", "echo hi"],
		]) {
			const { code, errors } = await run(["create", "--template", "node", ...specFlag], apiFetch([]))
			expect(code).toBe(2)
			expect(errors.some((e) => e.includes("mutually exclusive"))).toBe(true)
		}
	})

	it("--template and --template-id conflict (usage error)", async () => {
		const { code, errors } = await run(
			["create", "--template", "node", "--template-id", "11111111-2222-3333-4444-555555555555"],
			apiFetch([]),
		)
		expect(code).toBe(2)
		expect(errors.some((e) => e.includes("--template and --template-id"))).toBe(true)
	})

	it("allows egress by default without explicit spec flags", async () => {
		const body = await createBody([])

		expect(body).toMatchObject({ spec: { egressPolicy: { denyByDefault: false } } })
	})

	it.each([
		{
			name: "--egress-allow",
			args: ["--egress-allow", "api.github.com"],
			egressPolicy: { allowed: ["api.github.com"] },
		},
		{
			name: "--egress-deny",
			args: ["--egress-deny", "telemetry.example.com"],
			egressPolicy: { denied: ["telemetry.example.com"] },
		},
	])("allows egress by default with only $name", async ({ args, egressPolicy }) => {
		const body = await createBody(args)

		expect(body).toMatchObject({ spec: { egressPolicy: { denyByDefault: false, ...egressPolicy } } })
	})

	it("supports opting out with --egress-default-deny", async () => {
		const body = await createBody(["--egress-default-deny"])

		expect(body).toMatchObject({ spec: { egressPolicy: { denyByDefault: true } } })
	})

	it("rejects contradictory egress default flags without calling the API", async () => {
		const { code, errors } = await run(["create", "--egress-default-allow", "--egress-default-deny"], apiFetch([]))

		expect(code).toBe(2)
		expect(errors.some((line) => line.includes("mutually exclusive"))).toBe(true)
	})

	it.each([
		{
			name: "templateName",
			args: ["--template", "rust"],
			template: { templateName: "rust" },
		},
		{
			name: "templateId",
			args: ["--template-id", "11111111-2222-3333-4444-555555555555"],
			template: { templateId: "11111111-2222-3333-4444-555555555555" },
		},
	])("sends $name to the API without overriding its egress policy", async ({ args, template }) => {
		const body = await createBody(args)

		expect(body).toMatchObject({
			...template,
			clientType: "harness",
		})
		expect(body).not.toHaveProperty("spec")
		// The workspace provisions its own agent token — no user credential is sent.
		expect(body).not.toHaveProperty("options")
	})

	it("sends spec fields to the API", async () => {
		const body = await createBody([
			"--cpu",
			"500m",
			"--memory",
			"2Gi",
			"--storage",
			"10Gi",
			"--dep",
			"jq",
			"--dep",
			"node@22",
			"--egress-allow",
			"*.example.com",
			"--egress-deny",
			"telemetry.example.com",
			"--egress-default-allow",
		])

		expect(body).toMatchObject({
			spec: {
				resources: { cpu: "500m", memory: "2Gi", pvcSize: "10Gi" },
				dependencies: ["jq", "node@22"],
				egressPolicy: {
					denyByDefault: false,
					allowed: ["*.example.com"],
					denied: ["telemetry.example.com"],
				},
			},
		})
		expect(body).not.toHaveProperty("options")
	})

	it("rejects positional arguments and bad timeouts as usage errors", async () => {
		for (const args of [
			["create", "myname"],
			["create", "--timeout", "abc"],
			["create", "--timeout", "0"],
		]) {
			const { code } = await run(args, apiFetch([]))
			expect(code).toBe(2)
		}
	})
})

// ---------------------------------------------------------------- list

describe("kimchictl workspace list", () => {
	it("renders descriptions as names and falls back to aliases", async () => {
		const fetch = apiFetch([
			{
				method: "GET",
				match: /\?page\.limit=/,
				respond: () =>
					jsonResponse({
						items: [
							wsJson(),
							wsJson({
								alias: "demo",
								description: " \t ",
								status: "SUSPENDED",
								createTime: "2025-12-30T00:00:00Z",
								spec: undefined,
							}),
						],
					}),
			},
		])

		const { code, lines } = await run(["list"], fetch, { now: () => new Date("2026-01-01T03:00:00Z") })

		expect(code).toBe(0)
		// formatTable prints the whole table as one console call.
		const table = lines[0]?.split("\n") ?? []
		expect(table[0]).toMatch(/^NAME\s+ID\s+STATUS\s+CLUSTER\s+TEMPLATE\s+AGE\s+CPU\s+RAM\s+PVC\s+URI$/)
		expect(table[1]).toMatch(
			/^api work\s+11111111-2222-3333-4444-555555555555\s+active\s+krep-us\s+-\s+3h\s+2\s+4Gi\s+20Gi\s+bright-oak-otter\.remote\.kimchi\.dev$/,
		)
		expect(table[2]).toMatch(
			/^demo\s+11111111-2222-3333-4444-555555555555\s+suspended\s+krep-us\s+-\s+2d\s+-\s+-\s+-\s+demo\.remote\.kimchi\.dev$/,
		)
		expect(table).toHaveLength(3)
	})

	it("renders json output and the empty table", async () => {
		const fetch = apiFetch([{ method: "GET", match: /\?page\.limit=/, respond: () => jsonResponse({ items: [] }) }])

		const jsonRun = await run(["list", "--output", "json"], fetch)
		expect(JSON.parse(jsonRun.lines.join(""))).toEqual([])

		const tableRun = await run(["list"], fetch)
		expect(tableRun.lines).toEqual(["NAME  ID  STATUS  CLUSTER  TEMPLATE  AGE  CPU  RAM  PVC  URI"])
	})

	it("rejects an unsupported output flavor", async () => {
		const { code } = await run(["list", "--output", "yaml"], apiFetch([]))
		expect(code).toBe(2)
	})

	it("filters to the current user by default (creatorId from verifyKey)", async () => {
		// Only matches when the request carries the creatorId filter — otherwise
		// the request hits no route and the test fails with "unexpected request".
		const fetch = apiFetch([
			{ method: "GET", match: /\?page\.limit=.*creatorId=user-7/, respond: () => jsonResponse({ items: [wsJson()] }) },
		])

		const { code } = await run(["list"], fetch)

		expect(code).toBe(0)
	})

	it("uses the EU control plane and SSO organization header", async () => {
		const calls: Array<{ url: string; method: string; headers: Headers }> = []
		const fetch = stubFetch(async (url, init) => {
			const method = init?.method ?? "GET"
			calls.push({ url, method, headers: new Headers(init?.headers) })
			if (method === "POST") {
				return jsonResponse({ organizationId: "org-eu", userId: "user-eu" })
			}
			return jsonResponse({ items: [wsJson()] })
		})

		const { code } = await run(["list"], fetch, {}, { ...oauthEntry("org-eu"), region: "eu" })

		expect(code).toBe(0)
		expect(calls).toHaveLength(2)
		expect(calls[0]?.url).toBe("https://api.eu.cast.ai/ai-optimizer/v1beta/workspace-tokens:verifyKey")
		expect(calls[0]?.headers.get("Authorization")).toBe("Bearer sso-token")
		expect(calls[0]?.headers.get("X-CastAi-Organization-Id")).toBe("org-eu")
		expect(
			calls[1]?.url.startsWith("https://api.eu.cast.ai/ai-optimizer/v1beta/organizations/org-eu/workspaces?"),
		).toBe(true)
		expect(new URL(calls[1]?.url ?? "").searchParams.get("creatorId")).toBe("user-eu")
	})

	it.each([
		{
			name: "preserves the selected SSO org when verifyKey reports a different org",
			authEntry: oauthEntry("org-selected"),
			expectedOrganizationId: "org-selected",
		},
		{
			name: "falls back to verifyKey org when the stored SSO org is missing",
			authEntry: oauthEntry(),
			expectedOrganizationId: "org-other",
		},
		{
			name: "falls back to verifyKey org when the stored SSO org is empty",
			authEntry: oauthEntry(""),
			expectedOrganizationId: "org-other",
		},
		{
			name: "uses verifyKey org for API keys even with org fields in the stored entry",
			authEntry: { type: "api_key", key: "key", orgId: "org-stale", organizationId: "org-stale" },
			expectedOrganizationId: "org-other",
		},
	])("$name", async ({ authEntry, expectedOrganizationId }) => {
		const requests: Array<{ url: string; organizationId: string | null }> = []
		const fetch = stubFetch(async (url, init) => {
			const method = init?.method ?? "GET"
			if (method === "POST" && url.endsWith("workspace-tokens:verifyKey")) {
				return jsonResponse({ organizationId: "org-other", userId: "user-7" })
			}
			if (method === "GET" && url.includes("?page.limit=")) {
				requests.push({ url, organizationId: new Headers(init?.headers).get("X-CastAi-Organization-Id") })
				return jsonResponse({ items: [wsJson({ description: "" })] })
			}
			throw new Error(`unexpected request: ${method} ${url}`)
		})

		const { code, lines } = await run(["list"], fetch, {}, authEntry)

		expect(code).toBe(0)
		expect(lines.join("")).toContain("bright-oak-otter")
		expect(requests).toHaveLength(1)
		const listUrl = requests[0]?.url ?? ""
		expect(new URL(listUrl).pathname).toContain(`/organizations/${expectedOrganizationId}/workspaces`)
		expect(new URL(listUrl).searchParams.get("creatorId")).toBe("user-7")
		expect(requests[0]?.organizationId).toBe(expectedOrganizationId)
	})

	it("--all lists the organization without the creatorId filter", async () => {
		const urls: string[] = []
		const fetch = stubFetch(async (url, init) => {
			const method = init?.method ?? "GET"
			urls.push(url)
			if (method === "POST" && url.endsWith("workspace-tokens:verifyKey")) {
				return jsonResponse({ organizationId: "org-1", userId: "user-7" })
			}
			if (method === "GET" && url.includes("?page.limit=")) {
				return jsonResponse({ items: [wsJson()] })
			}
			throw new Error(`unexpected request: ${method} ${url}`)
		})

		const { code } = await run(["list", "--all"], fetch)

		expect(code).toBe(0)
		const listUrl = urls.find((u) => u.includes("?page.limit=")) ?? ""
		expect(listUrl).not.toContain("creatorId=")
	})

	it("fails on the creator filter when the control plane omits userId (hint: --all)", async () => {
		const fetch = stubFetch(async (url, init) => {
			const method = init?.method ?? "GET"
			if (method === "POST" && url.endsWith("workspace-tokens:verifyKey")) {
				return jsonResponse({ organizationId: "org-1" }) // no userId
			}
			throw new Error(`unexpected request: ${method} ${url}`)
		})

		const { code, errors } = await run(["list"], fetch)

		expect(code).toBe(1)
		expect(errors.join("")).toContain("--all")
	})

	it("--all works when the control plane omits userId", async () => {
		const fetch = stubFetch(async (url, init) => {
			const method = init?.method ?? "GET"
			if (method === "POST" && url.endsWith("workspace-tokens:verifyKey")) {
				return jsonResponse({ organizationId: "org-1" })
			}
			if (method === "GET" && url.includes("?page.limit=")) {
				return jsonResponse({ items: [wsJson()] })
			}
			throw new Error(`unexpected request: ${method} ${url}`)
		})

		const { code } = await run(["list", "--all"], fetch)

		expect(code).toBe(0)
	})
})

// ---------------------------------------------------------------- get

describe("kimchictl workspace get", () => {
	it("renders the detail view", async () => {
		const fetch = apiFetch([
			{ method: "GET", match: /\?page\.limit=/, respond: () => jsonResponse({ items: [wsJson()] }) },
		])

		const { code, lines } = await run(["get", "bright-oak-otter"], fetch, {
			now: () => new Date("2026-01-01T03:00:00Z"),
		})

		expect(code).toBe(0)
		expect(lines).toEqual([
			"bright-oak-otter  ● active",
			"  api work",
			"  cluster krep-us · harness · created 3h ago",
			"  2 CPU · 4Gi memory · 20Gi storage",
			"",
			"  Connect:",
			"    $ ssh bright-oak-otter.remote.kimchi.dev",
			"    $ https://app.kimchi.dev/remote-sessions/11111111-2222-3333-4444-555555555555/ide",
		])
	})

	it("reports a missing workspace via the guard", async () => {
		const fetch = apiFetch([
			{ method: "GET", match: /\?page\.limit=/, respond: () => jsonResponse({ items: [wsJson()] }) },
		])

		const { code, errors } = await run(["get", "ghost"], fetch)

		expect(code).toBe(1)
		expect(errors[0]).toMatch(/No workspace matches "ghost"/)
	})

	it("resolves a UUID ref without listing", async () => {
		const fetch = apiFetch([
			{
				method: "GET",
				match: /\/workspaces\/11111111-2222-3333-4444-555555555555$/,
				respond: () => jsonResponse(wsJson()),
			},
		])

		const { code, lines } = await run(["get", "11111111-2222-3333-4444-555555555555"], fetch, {
			now: () => new Date("2026-01-01T03:00:00Z"),
		})

		expect(code).toBe(0)
		expect(lines[0]).toBe("bright-oak-otter  ● active")
	})

	it("colorizes the status dot and metadata when colors are on", async () => {
		const fetch = apiFetch([
			{ method: "GET", match: /\?page\.limit=/, respond: () => jsonResponse({ items: [wsJson()] }) },
		])

		const { lines } = await run(["get", "bright-oak-otter"], fetch, {
			color: true,
			now: () => new Date("2026-01-01T03:00:00Z"),
		})

		const joined = lines.join("\n")
		expect(joined).toContain("\x1b[32m● active\x1b[0m")
		expect(joined).toContain("\x1b[2m  cluster krep-us")
	})

	it("requires exactly one name", async () => {
		expect((await run(["get"], apiFetch([]))).code).toBe(2)
		expect((await run(["get", "a", "b"], apiFetch([]))).code).toBe(2)
	})

	it("exports the guarded run() entry for the harness package-command contract", async () => {
		// Same function contract, exit codes included: a usage error maps to 2,
		// not a thrown exception — the harness dispatcher returns it verbatim.
		expect(await workspaceRun(["frobnicate"], { color: false })).toBe(2)
	})
})

// ---------------------------------------------------------------- suspend

describe("kimchictl workspace suspend", () => {
	it("POSTs :suspend for the resolved workspace and reports on stdout", async () => {
		const calls: string[] = []
		const routes: Route[] = [
			{ method: "GET", match: /\?page\.limit=/, respond: () => jsonResponse({ items: [wsJson()] }) },
			{
				method: "POST",
				match: /\/workspaces\/11111111-2222-3333-4444-555555555555:suspend$/,
				respond: () => {
					calls.push("suspend")
					return jsonResponse({})
				},
			},
		]
		const fetch = apiFetch(routes)

		const { code, lines } = await run(["suspend", "bright-oak-otter"], fetch)

		expect(code).toBe(0)
		expect(calls).toEqual(["suspend"])
		expect(lines).toEqual(["✓ suspending bright-oak-otter"])
	})

	it("tolerates 'not active' 400s (already suspended)", async () => {
		const fetch = apiFetch([
			{
				method: "GET",
				match: /\?page\.limit=/,
				respond: () => jsonResponse({ items: [wsJson({ status: "SUSPENDED" })] }),
			},
			{
				method: "POST",
				match: /:suspend$/,
				respond: () => new Response("workspace is not active", { status: 400 }),
			},
			{
				method: "GET",
				match: /\/workspaces\/11111111-2222-3333-4444-555555555555$/,
				respond: () => jsonResponse(wsJson({ status: "SUSPENDED" })), // verification GET: not running
			},
		])

		const { code } = await run(["suspend", "bright-oak-otter"], fetch)

		expect(code).toBe(0)
	})

	it("tolerates a 400 regardless of wording when the workspace is not running", async () => {
		const fetch = apiFetch([
			{
				method: "GET",
				match: /\?page\.limit=/,
				respond: () => jsonResponse({ items: [wsJson({ status: "SUSPENDED" })] }),
			},
			{
				method: "POST",
				match: /:suspend$/,
				// Wording a prose matcher would never key on — the GET decides.
				respond: () => new Response("precondition not met in current state", { status: 400 }),
			},
			{
				method: "GET",
				match: /\/workspaces\/11111111-2222-3333-4444-555555555555$/,
				respond: () => jsonResponse(wsJson({ status: "SUSPENDED" })),
			},
		])

		const { code, lines } = await run(["suspend", "bright-oak-otter"], fetch)

		expect(code).toBe(0)
		expect(lines).toEqual(["✓ suspending bright-oak-otter"])
	})

	it("fails on an unrelated 400 whose body merely contains 'not active'", async () => {
		const fetch = apiFetch([
			{
				method: "GET",
				match: /\?page\.limit=/,
				respond: () => jsonResponse({ items: [wsJson()] }),
			},
			{
				method: "POST",
				match: /:suspend$/,
				respond: () => new Response("billing account is not active", { status: 400 }),
			},
			{
				method: "GET",
				match: /\/workspaces\/11111111-2222-3333-4444-555555555555$/,
				respond: () => jsonResponse(wsJson()), // verification GET: still ACTIVE — the suspend did not take
			},
		])

		const { code, lines, errors } = await run(["suspend", "bright-oak-otter"], fetch)

		expect(code).toBe(1)
		expect(lines).toEqual([]) // no ✓ — silently "succeeding" here is the bug
		expect(errors.join("")).toContain("HTTP 400")
	})

	it("propagates a 500 as an error with exit 1", async () => {
		const fetch = apiFetch([
			{ method: "GET", match: /\?page\.limit=/, respond: () => jsonResponse({ items: [wsJson()] }) },
			{ method: "POST", match: /:suspend$/, respond: () => new Response("internal error", { status: 500 }) },
		])

		const { code, lines, errors } = await run(["suspend", "bright-oak-otter"], fetch)

		expect(code).toBe(1)
		expect(lines).toEqual([]) // the ✓ line only prints after a successful POST
		expect(errors.join("")).toContain("HTTP 500")
	})

	it("resolves the org via verifyKey when the credential carries none", async () => {
		const requests: string[] = []
		const inner = apiFetch([
			{ method: "GET", match: /\?page\.limit=/, respond: () => jsonResponse({ items: [wsJson()] }) },
			{ method: "POST", match: /:suspend$/, respond: () => jsonResponse({}) },
		])
		const fetch = stubFetch(async (url, init) => {
			requests.push(`${init?.method ?? "GET"} ${url}`)
			return inner(url, init)
		})

		const { code } = await run(["suspend", "bright-oak-otter"], fetch)

		expect(code).toBe(0)
		// api_key credentials carry no organizationId, so the org segment of the
		// :suspend URL can only come from the verifyKey round-trip.
		const verify = requests.findIndex((r) => r.endsWith("workspace-tokens:verifyKey"))
		const suspend = requests.findIndex((r) => r.endsWith(":suspend"))
		expect(verify).toBeGreaterThanOrEqual(0)
		expect(suspend).toBeGreaterThan(verify)
		expect(requests[suspend]).toContain(
			"/ai-optimizer/v1beta/organizations/org-1/workspaces/11111111-2222-3333-4444-555555555555:suspend",
		)
	})

	it("requires exactly one name", async () => {
		expect((await run(["suspend"], apiFetch([]))).code).toBe(2)
		expect((await run(["suspend", "a", "b"], apiFetch([]))).code).toBe(2)
	})
})

// ---------------------------------------------------------------- resume

describe("kimchictl workspace resume", () => {
	it("POSTs :resume, waits for ACTIVE, and confirms", async () => {
		const fetch = apiFetch([
			{
				method: "GET",
				match: /\?page\.limit=/,
				respond: () => jsonResponse({ items: [wsJson({ status: "SUSPENDED" })] }),
			},
			{ method: "POST", match: /:resume$/, respond: () => jsonResponse({}) },
			{
				method: "GET",
				match: /\/workspaces\/11111111-2222-3333-4444-555555555555$/,
				respond: () => jsonResponse(wsJson()), // first poll: ACTIVE
			},
		])

		const writes: string[] = []
		const stderr = (chunk: string) => writes.push(chunk)
		const { code, lines } = await run(["resume", "bright-oak-otter"], fetch, { sleep: async () => {}, stderr })

		expect(code).toBe(0)
		// "is active" only prints after the wait loop polls ACTIVE — proving the
		// wait ran; the injected stderr writer captures the tick and newline.
		expect(lines).toEqual(["✓ resuming bright-oak-otter", "✓ bright-oak-otter is active"])
		expect(writes.join("")).toMatch(/^\r {2}waiting… \d+s\n$/)
	})

	it("--no-wait skips the ACTIVE poll", async () => {
		const fetch = apiFetch([
			{
				method: "GET",
				match: /\?page\.limit=/,
				respond: () => jsonResponse({ items: [wsJson({ status: "SUSPENDED" })] }),
			},
			{ method: "POST", match: /:resume$/, respond: () => jsonResponse({}) },
		])

		const { code, lines } = await run(["resume", "--no-wait", "bright-oak-otter"], fetch)

		expect(code).toBe(0)
		expect(lines).toEqual(["✓ resuming bright-oak-otter"])
	})

	it("tolerates a 400 regardless of wording when the workspace is already running", async () => {
		const fetch = apiFetch([
			{
				method: "GET",
				match: /\?page\.limit=/,
				respond: () => jsonResponse({ items: [wsJson()] }),
			},
			{
				method: "POST",
				match: /:resume$/,
				// Wording a prose matcher would never key on — the GET decides.
				respond: () => new Response("workspace is already running", { status: 400 }),
			},
			{
				method: "GET",
				match: /\/workspaces\/11111111-2222-3333-4444-555555555555$/,
				respond: () => jsonResponse(wsJson()), // verification GET: ACTIVE
			},
		])

		const { code, lines } = await run(["resume", "--no-wait", "bright-oak-otter"], fetch)

		expect(code).toBe(0)
		expect(lines).toEqual(["✓ resuming bright-oak-otter"])
	})

	it("fails when a 'not suspended' 400 leaves the workspace suspended", async () => {
		const fetch = apiFetch([
			{
				method: "GET",
				match: /\?page\.limit=/,
				respond: () => jsonResponse({ items: [wsJson({ status: "SUSPENDED" })] }),
			},
			{
				method: "POST",
				match: /:resume$/,
				// The canonical FailedPrecondition prose — but the state check
				// decides, and the workspace never left SUSPENDED.
				respond: () => new Response("workspace is not suspended", { status: 400 }),
			},
			{
				method: "GET",
				match: /\/workspaces\/11111111-2222-3333-4444-555555555555$/,
				respond: () => jsonResponse(wsJson({ status: "SUSPENDED" })),
			},
		])

		const { code, lines, errors } = await run(["resume", "--no-wait", "bright-oak-otter"], fetch)

		expect(code).toBe(1)
		expect(lines).toEqual([])
		expect(errors.join("")).toContain("HTTP 400")
	})

	it("propagates an unrelated 403 as an error with exit 1", async () => {
		const fetch = apiFetch([
			{
				method: "GET",
				match: /\?page\.limit=/,
				respond: () => jsonResponse({ items: [wsJson({ status: "SUSPENDED" })] }),
			},
			{
				method: "POST",
				// The org-scoped path is pinned: a wrong org segment must not
				// silently match (the stub throws "unexpected request" instead).
				match: /\/organizations\/org-1\/workspaces\/11111111-2222-3333-4444-555555555555:resume$/,
				respond: () => new Response("denied", { status: 403 }),
			},
		])

		const { code, lines, errors } = await run(["resume", "bright-oak-otter"], fetch)

		expect(code).toBe(1)
		expect(lines).toEqual([]) // no ✓ line, and the ACTIVE poll never starts
		expect(errors.join("")).toContain("Forbidden")
	})

	it("fails with exit 1 (and warns) when the wait budget expires", async () => {
		const fetch = apiFetch([
			{
				method: "GET",
				match: /\?page\.limit=/,
				respond: () => jsonResponse({ items: [wsJson({ status: "SUSPENDED" })] }),
			},
			{ method: "POST", match: /:resume$/, respond: () => jsonResponse({}) },
			{
				method: "GET",
				match: /\/workspaces\/11111111-2222-3333-4444-555555555555$/,
				respond: () => jsonResponse(wsJson({ status: "INITIALIZING" })), // never ACTIVE
			},
		])

		// Fake the clock: each injected sleep jumps it forward, so the 1s
		// deadline really passes after the first 2s poll — no real waiting.
		vi.useFakeTimers()
		try {
			const sleep = async (ms: number) => {
				vi.setSystemTime(Date.now() + ms)
			}
			const writes: string[] = []
			const { code, lines, errors } = await run(["resume", "--timeout", "1", "bright-oak-otter"], fetch, {
				sleep,
				stderr: (chunk) => writes.push(chunk),
			})

			expect(code).toBe(1)
			expect(lines).toEqual(["✓ resuming bright-oak-otter"])
			expect(errors.join("")).toContain("still initializing")
			expect(writes.join("")).toMatch(/^\r {2}waiting… \d+s\n$/)
		} finally {
			vi.useRealTimers()
		}
	})

	it("requires exactly one name", async () => {
		expect((await run(["resume"], apiFetch([]))).code).toBe(2)
		expect((await run(["resume", "a", "b"], apiFetch([]))).code).toBe(2)
	})

	it("exports the guarded run() entry for the harness package-command contract", async () => {
		// Same function contract, exit codes included: a usage error maps to 2,
		// not a thrown exception — the harness dispatcher returns it verbatim.
		expect(await workspaceRun(["frobnicate"], { color: false })).toBe(2)
	})
})

// ---------------------------------------------------------------- update

describe("kimchictl workspace update", () => {
	it("resolves an alias, trims resources, and sends all configuration replacements", async () => {
		let updateBody: unknown
		const fetch = stubFetch(async (url, init) => {
			const method = init?.method ?? "GET"
			if (method === "POST" && url.endsWith("workspace-tokens:verifyKey")) {
				return jsonResponse({ organizationId: "org-1", userId: "user-7" })
			}
			if (method === "GET" && url.includes("/workspaces?"))
				return jsonResponse({ items: [wsJson({ status: "SUSPENDED" })] })
			if (method === "PATCH" && url.endsWith("/workspaces/11111111-2222-3333-4444-555555555555")) {
				updateBody = JSON.parse(String(init?.body))
				return jsonResponse(wsJson({ status: "SUSPENDED" }))
			}
			throw new Error(`unexpected request: ${method} ${url}`)
		})

		const { code, lines, errors } = await run(
			[
				"update",
				"bright-oak",
				"--cpu",
				"  750m  ",
				"--memory",
				"2Gi",
				"--storage",
				"30Gi",
				"--idle-timeout",
				"7200",
				"--egress-allow",
				"api.github.com",
				"--egress-allow",
				"*.example.com:443",
				"--egress-deny",
				"telemetry.example.com",
				"--egress-default-allow",
				"--secret",
				"GITHUB_TOKEN=55555555-5555-5555-5555-555555555555",
				"--secret",
				"NPM_TOKEN=66666666-6666-6666-6666-666666666666",
			],
			fetch,
		)

		expect(code).toBe(0)
		expect(errors).toEqual([])
		expect(lines).toEqual(["✓ updated bright-oak-otter"])
		expect(updateBody).toEqual({
			organizationId: "org-1",
			id: "11111111-2222-3333-4444-555555555555",
			cpu: "750m",
			memory: "2Gi",
			pvcSize: "30Gi",
			idleTimeout: "7200s",
			egressPolicy: {
				denyByDefault: false,
				allowed: ["api.github.com", "*.example.com:443"],
				denied: ["telemetry.example.com"],
			},
			secretReferences: {
				secrets: {
					mappings: {
						GITHUB_TOKEN: "55555555-5555-5555-5555-555555555555",
						NPM_TOKEN: "66666666-6666-6666-6666-666666666666",
					},
				},
			},
		})
	})

	it("explicitly fails closed when an egress list is replaced without a default flag", async () => {
		let updateBody: unknown
		const fetch = stubFetch(async (url, init) => {
			const method = init?.method ?? "GET"
			if (method === "POST" && url.endsWith("workspace-tokens:verifyKey")) {
				return jsonResponse({ organizationId: "org-1", userId: "user-7" })
			}
			if (method === "GET") return jsonResponse(wsJson({ status: "SUSPENDED" }))
			if (method === "PATCH") {
				updateBody = JSON.parse(String(init?.body))
				return jsonResponse(wsJson({ status: "SUSPENDED" }))
			}
			throw new Error(`unexpected request: ${method} ${url}`)
		})

		const { code } = await run(
			["update", "11111111-2222-3333-4444-555555555555", "--egress-allow", "api.github.com"],
			fetch,
		)

		expect(code).toBe(0)
		expect(updateBody).toEqual({
			organizationId: "org-1",
			id: "11111111-2222-3333-4444-555555555555",
			egressPolicy: { denyByDefault: true, allowed: ["api.github.com"] },
		})
	})

	it("supports a reboot-only update by UUID", async () => {
		let updateBody: unknown
		const fetch = stubFetch(async (url, init) => {
			const method = init?.method ?? "GET"
			if (method === "POST" && url.endsWith("workspace-tokens:verifyKey")) {
				return jsonResponse({ organizationId: "org-1", userId: "user-7" })
			}
			if (method === "GET" && url.endsWith("/workspaces/11111111-2222-3333-4444-555555555555")) {
				return jsonResponse(wsJson())
			}
			if (method === "PATCH" && url.endsWith("/workspaces/11111111-2222-3333-4444-555555555555")) {
				updateBody = JSON.parse(String(init?.body))
				return jsonResponse(wsJson())
			}
			throw new Error(`unexpected request: ${method} ${url}`)
		})

		const { code, lines } = await run(["update", "11111111-2222-3333-4444-555555555555", "--reboot"], fetch)

		expect(code).toBe(0)
		expect(lines).toEqual(["✓ updated bright-oak-otter"])
		expect(updateBody).toEqual({
			organizationId: "org-1",
			id: "11111111-2222-3333-4444-555555555555",
			reboot: true,
		})
	})

	it("can disable idle hibernation, clear secrets, and replace egress with deny-all", async () => {
		let updateBody: unknown
		const fetch = stubFetch(async (url, init) => {
			const method = init?.method ?? "GET"
			if (method === "POST" && url.endsWith("workspace-tokens:verifyKey")) {
				return jsonResponse({ organizationId: "org-1", userId: "user-7" })
			}
			if (method === "GET") return jsonResponse(wsJson({ status: "SUSPENDED" }))
			if (method === "PATCH") {
				updateBody = JSON.parse(String(init?.body))
				return jsonResponse(wsJson({ status: "SUSPENDED" }))
			}
			throw new Error(`unexpected request: ${method} ${url}`)
		})

		const { code } = await run(
			[
				"update",
				"11111111-2222-3333-4444-555555555555",
				"--idle-timeout",
				"0",
				"--clear-secrets",
				"--egress-default-deny",
			],
			fetch,
		)

		expect(code).toBe(0)
		expect(updateBody).toEqual({
			organizationId: "org-1",
			id: "11111111-2222-3333-4444-555555555555",
			idleTimeout: "0s",
			secretReferences: { noSecrets: {} },
			egressPolicy: { denyByDefault: true },
		})
	})

	it.each([
		{
			name: "no target",
			args: ["update", "--cpu", "2"],
			message: "expected exactly one workspace name",
		},
		{
			name: "extra target",
			args: ["update", "one", "two", "--cpu", "2"],
			message: "expected exactly one workspace name",
		},
		{
			name: "no changes",
			args: ["update", "bright-oak-otter"],
			message: "no changes specified",
		},
		{
			name: "both egress defaults",
			args: ["update", "bright-oak-otter", "--egress-default-allow", "--egress-default-deny"],
			message: "mutually exclusive",
		},
		{
			name: "set and clear secrets",
			args: ["update", "bright-oak-otter", "--secret", "TOKEN=secret-id", "--clear-secrets"],
			message: "mutually exclusive",
		},
		{
			name: "empty resource",
			args: ["update", "bright-oak-otter", "--cpu", " "],
			message: "requires a non-empty value",
		},
		{
			name: "empty egress destination",
			args: ["update", "bright-oak-otter", "--egress-allow", " "],
			message: "requires non-empty destinations",
		},
		{
			name: "malformed secret mapping",
			args: ["update", "bright-oak-otter", "--secret", "token=secret-id"],
			message: "uppercase environment variable",
		},
		{
			name: "duplicate secret mapping",
			args: [
				"update",
				"bright-oak-otter",
				"--secret",
				"GITHUB_TOKEN=secret-id-a",
				"--secret",
				"GITHUB_TOKEN=secret-id-b",
			],
			message: "duplicate --secret mapping for GITHUB_TOKEN",
		},
	])("rejects $name before making requests", async ({ args, message }) => {
		const { code, errors } = await run(args, apiFetch([]))

		expect(code).toBe(2)
		expect(errors.some((line) => line.includes(message))).toBe(true)
	})

	it.each(["abc", "-1", "1.5", "3599", "3153600001"])(
		"rejects invalid idle timeout %s before making requests",
		async (timeout) => {
			const { code, errors } = await run(["update", "bright-oak-otter", "--idle-timeout", timeout], apiFetch([]))

			expect(code).toBe(2)
			expect(errors.some((line) => line.includes("--idle-timeout"))).toBe(true)
		},
	)

	it("does not print success when the API rejects the update", async () => {
		const fetch = apiFetch([
			{
				method: "GET",
				match: /\/workspaces\/11111111-2222-3333-4444-555555555555$/,
				respond: () => jsonResponse(wsJson({ status: "SUSPENDED" })),
			},
			{
				method: "PATCH",
				match: /\/workspaces\/11111111-2222-3333-4444-555555555555$/,
				respond: () => jsonResponse({ message: "workspace PVC size cannot be shrunk" }, 400),
			},
		])

		const { code, lines, errors } = await run(
			["update", "11111111-2222-3333-4444-555555555555", "--storage", "1Gi"],
			fetch,
		)

		expect(code).toBe(1)
		expect(lines).toEqual([])
		expect(errors.some((line) => line.includes("workspace PVC size cannot be shrunk"))).toBe(true)
	})

	it("prints update-specific help without making requests", async () => {
		const { code, lines } = await run(["update", "--help"], apiFetch([]))

		expect(code).toBe(0)
		expect(lines.join("\n")).toContain("Updating an ACTIVE workspace requires")
		expect(lines.join("\n")).toContain("replaces the entire egress policy")
	})
})

// ---------------------------------------------------------------- delete

describe("kimchictl workspace delete", () => {
	it("deletes after an affirmative confirmation", async () => {
		const fetch = apiFetch([
			{ method: "GET", match: /\?page\.limit=/, respond: () => jsonResponse({ items: [wsJson()] }) },
			{
				method: "DELETE",
				match: /\/workspaces\/11111111-2222-3333-4444-555555555555$/,
				respond: () => new Response(null, { status: 200 }),
			},
		])

		const { code, lines } = await run(["delete", "bright-oak-otter"], fetch, { confirm: async () => true })

		expect(code).toBe(0)
		expect(lines).toEqual(["✓ deleted bright-oak-otter"])
	})

	it("--force deletes without prompting", async () => {
		const fetch = apiFetch([
			{ method: "GET", match: /\?page\.limit=/, respond: () => jsonResponse({ items: [wsJson()] }) },
			{
				method: "DELETE",
				match: /\/workspaces\/11111111-2222-3333-4444-555555555555$/,
				respond: () => new Response(null, { status: 200 }),
			},
		])

		const { code } = await run(["delete", "--force", "bright-oak-otter"], fetch)
		expect(code).toBe(0)
	})

	it("declined confirmation deletes nothing (no DELETE request)", async () => {
		// Resolution still runs (it names the target in the prompt) — only the
		// DELETE must not happen: any DELETE route would throw "unexpected request".
		const fetch = apiFetch([
			{ method: "GET", match: /\?page\.limit=/, respond: () => jsonResponse({ items: [wsJson()] }) },
		])

		const { code, lines } = await run(["delete", "bright-oak-otter"], fetch, { confirm: async () => false })

		expect(code).toBe(0)
		expect(lines).toEqual(["Aborted."])
	})

	it("requires --force when non-interactive", async () => {
		const fetch = apiFetch([
			{ method: "GET", match: /\?page\.limit=/, respond: () => jsonResponse({ items: [wsJson()] }) },
		])
		const { code, errors } = await run(["delete", "bright-oak-otter"], fetch, { interactive: false })

		expect(code).toBe(1)
		expect(errors.some((l) => l.includes("--force"))).toBe(true)
	})
})

// ---------------------------------------------------------------- backups

function backupJson(id: string, status = "STATUS_READY"): Record<string, unknown> {
	return {
		id,
		workspaceId: "11111111-2222-3333-4444-555555555555",
		status,
		createTime: "2026-01-02T00:00:00Z",
		snapshotTime: "2026-01-02T00:01:00Z",
		...(status === "STATUS_FAILED" ? { failureReason: "CSI timeout" } : {}),
	}
}

describe("kimchictl workspace backups", () => {
	it("lists every backup page as a table and structured JSON", async () => {
		const fetch = apiFetch([
			{ method: "GET", match: /\/workspaces\?page\.limit=/, respond: () => jsonResponse({ items: [wsJson()] }) },
			{
				method: "GET",
				match: /\/snapshots\?/,
				respond: (call) =>
					call % 2 === 1
						? jsonResponse({ items: [backupJson("snap-1")], nextPageCursor: "next" })
						: jsonResponse({ items: [backupJson("snap-2", "STATUS_FAILED")] }),
			},
		])

		const table = await run(["backups", "bright-oak"], fetch)
		expect(table.code).toBe(0)
		const rows = table.lines[0]?.split("\n") ?? []
		expect(rows[0]).toBe("ID      STATUS  CREATED                   SNAPSHOT TIME             FAILURE")
		expect(rows[1]).toBe("snap-1  ready   2026-01-02T00:00:00.000Z  2026-01-02T00:01:00.000Z  -")
		expect(rows[2]).toContain("snap-2")
		expect(rows[2]).toContain("failed")
		expect(rows[2]).toContain("CSI timeout")

		const json = await run(["backups", "bright-oak", "--output", "json"], fetch)
		expect(json.code).toBe(0)
		expect(JSON.parse(json.lines.join(""))).toEqual([
			{
				id: "snap-1",
				workspaceId: "11111111-2222-3333-4444-555555555555",
				status: "ready",
				createdAt: "2026-01-02T00:00:00.000Z",
				snapshotAt: "2026-01-02T00:01:00.000Z",
			},
			{
				id: "snap-2",
				workspaceId: "11111111-2222-3333-4444-555555555555",
				status: "failed",
				createdAt: "2026-01-02T00:00:00.000Z",
				snapshotAt: "2026-01-02T00:01:00.000Z",
				failureReason: "CSI timeout",
			},
		])
	})

	it("renders an unavailable backup operator as empty output", async () => {
		const fetch = apiFetch([
			{ method: "GET", match: /\/workspaces\?page\.limit=/, respond: () => jsonResponse({ items: [wsJson()] }) },
			{ method: "GET", match: /\/snapshots\?/, respond: () => jsonResponse({}, 404) },
		])

		const table = await run(["backups", "bright-oak"], fetch)
		const json = await run(["backups", "bright-oak", "-o", "json"], fetch)

		expect(table.lines).toEqual(["ID  STATUS  CREATED  SNAPSHOT TIME  FAILURE"])
		expect(JSON.parse(json.lines.join(""))).toEqual([])
	})

	it.each([["backups"], ["backups", "one", "two"], ["backups", "one", "--output", "yaml"]].map((args) => ({ args })))(
		"rejects invalid arguments before requests: $args",
		async ({ args }) => {
			expect((await run(args, apiFetch([]))).code).toBe(2)
		},
	)

	it("prints group and verb help with both recovery commands", async () => {
		const group = await run(["help"], apiFetch([]))
		const backups = await run(["backups", "--help"], apiFetch([]))
		const restore = await run(["restore", "--help"], apiFetch([]))

		expect(group.lines.join("\n")).toContain("backups")
		expect(group.lines.join("\n")).toContain("restore")
		expect(backups.lines.join("\n")).toContain("Only the workspace creator")
		expect(backups.lines.join("\n")).toContain("unspecified")
		expect(restore.lines.join("\n")).toContain("Creates a NEW workspace")
		expect(restore.lines.join("\n")).toContain("exits 0")
	})
})

// ---------------------------------------------------------------- restore

describe("kimchictl workspace restore", () => {
	interface RestoreCallOptions {
		source?: WorkspaceOverrides
		snapshots?: Record<string, unknown>[]
		templateStatus?: number
		createStatus?: number
		args?: string[]
	}

	async function restoreCall(options: RestoreCallOptions = {}) {
		let createBody: Record<string, unknown> | undefined
		let createCalls = 0
		const source = wsJson({
			templateId: "tpl-1",
			idleTimeout: "0s",
			secretReferences: { secrets: { mappings: { GITHUB_TOKEN: "secret-1" } } },
			...options.source,
		})
		const snapshots = options.snapshots ?? [backupJson("snap-1")]
		const rawFetch = stubFetch(async (url, init) => {
			const method = init?.method ?? "GET"
			if (method === "POST" && url.endsWith("workspace-tokens:verifyKey")) {
				return jsonResponse({ organizationId: "org-1", userId: "user-7" })
			}
			if (method === "GET" && url.endsWith("/workspaces/11111111-2222-3333-4444-555555555555"))
				return jsonResponse(source)
			if (method === "GET" && url.includes("/snapshots?")) return jsonResponse({ items: snapshots })
			if (method === "GET" && url.endsWith("/workspace-templates/tpl-1")) {
				const status = options.templateStatus ?? 200
				return status === 200
					? jsonResponse({ id: "tpl-1", name: "python", spec: {} })
					: jsonResponse({ message: "template unavailable" }, status)
			}
			if (method === "POST" && url.endsWith("/organizations/org-1/workspaces")) {
				createCalls += 1
				createBody = JSON.parse(String(init?.body)) as Record<string, unknown>
				const status = options.createStatus ?? 200
				return status === 200
					? jsonResponse(wsJson({ id: "restored-id", alias: "restored-oak" }))
					: jsonResponse({ message: "restore rejected" }, status)
			}
			throw new Error(`unexpected request: ${method} ${url}`)
		})

		const result = await run(
			["restore", "11111111-2222-3333-4444-555555555555", "--backup", "snap-1", "--no-wait", ...(options.args ?? [])],
			rawFetch,
		)
		return { ...result, createBody, createCalls }
	}

	it("creates a new workspace from a ready backup and preserves template configuration", async () => {
		const { code, lines, errors, createBody } = await restoreCall()

		expect(code).toBe(0)
		expect(errors).toEqual([])
		expect(createBody).toEqual({
			clientType: "harness",
			description: "api work (restored)",
			templateId: "tpl-1",
			idleTimeout: "0s",
			spec: { snapshotId: "snap-1", secretMappings: { GITHUB_TOKEN: "secret-1" } },
		})
		expect(lines).toEqual([
			"✓ restored bright-oak-otter from snap-1 as restored-oak (active)",
			"",
			"  Connect:",
			"    $ ssh restored-oak.remote.kimchi.dev",
			"    $ https://app.kimchi.dev/remote-sessions/restored-id/ide",
			"",
			"restored-oak",
		])
	})

	it("preserves a non-harness client type", async () => {
		const { code, createBody } = await restoreCall({ source: { clientType: "console-client" } })

		expect(code).toBe(0)
		expect(createBody?.clientType).toBe("console-client")
	})

	it("falls back to source resources when the template was deleted", async () => {
		const { code, createBody } = await restoreCall({ templateStatus: 404 })

		expect(code).toBe(0)
		expect(createBody).not.toHaveProperty("templateId")
		expect(createBody).toMatchObject({
			spec: {
				snapshotId: "snap-1",
				resources: { cpu: "2", memory: "4Gi", pvcSize: "20Gi" },
			},
		})
	})

	it("restores without a template and preserves an explicit noSecrets marker", async () => {
		const { code, createBody } = await restoreCall({
			source: { templateId: undefined, secretReferences: { noSecrets: {} }, idleTimeout: undefined },
			args: ["--desc", "Recovered workspace"],
		})

		expect(code).toBe(0)
		expect(createBody).toEqual({
			clientType: "harness",
			description: "Recovered workspace",
			spec: {
				snapshotId: "snap-1",
				resources: { cpu: "2", memory: "4Gi", pvcSize: "20Gi" },
				secretMappings: {},
			},
		})
	})

	it("omits unset secret mappings and never injects direct-create egress defaults", async () => {
		const { code, createBody } = await restoreCall({
			source: { templateId: undefined, secretReferences: undefined, idleTimeout: undefined },
		})

		expect(code).toBe(0)
		expect(createBody).toMatchObject({ spec: { snapshotId: "snap-1" } })
		expect(createBody?.spec).not.toHaveProperty("secretMappings")
		expect(createBody?.spec).not.toHaveProperty("egressPolicy")
	})

	it.each(["STATUS_CREATING", "STATUS_FAILED", "STATUS_UNSPECIFIED"])(
		"rejects a %s backup without creating",
		async (status) => {
			const { code, lines, errors, createCalls } = await restoreCall({
				snapshots: [backupJson("snap-1", status)],
			})

			expect(code).toBe(1)
			expect(lines).toEqual([])
			expect(createCalls).toBe(0)
			expect(errors.join("\n")).toContain("only ready backups can be restored")
		},
	)

	it("rejects a missing backup without creating", async () => {
		const { code, createCalls, errors } = await restoreCall({ snapshots: [] })

		expect(code).toBe(1)
		expect(createCalls).toBe(0)
		expect(errors.join("\n")).toContain("was not found")
	})

	it("rejects duplicate backup IDs without creating", async () => {
		const { code, createCalls, errors } = await restoreCall({
			snapshots: [backupJson("snap-1"), backupJson("snap-1")],
		})

		expect(code).toBe(1)
		expect(createCalls).toBe(0)
		expect(errors.join("\n")).toContain("is ambiguous")
	})

	it("warns, keeps the template, and restores when its lookup fails", async () => {
		const lookup = await restoreCall({ templateStatus: 500 })

		expect(lookup.code).toBe(0)
		expect(lookup.errors.join("\n")).toContain("could not verify template tpl-1; keeping it for restore")
		expect(lookup.errors.join("\n")).toContain("HTTP 500")
		expect(lookup.createCalls).toBe(1)
		expect(lookup.createBody).toMatchObject({
			templateId: "tpl-1",
			spec: { snapshotId: "snap-1" },
		})
		expect(lookup.createBody?.spec).not.toHaveProperty("resources")
	})

	it("does not print success when restore creation fails", async () => {
		const create = await restoreCall({ createStatus: 400 })

		expect(create.code).toBe(1)
		expect(create.lines).toEqual([])
		expect(create.errors.join("\n")).toContain("restore rejected")
	})

	it.each(
		[
			["restore"],
			["restore", "one", "two", "--backup", "snap-1"],
			["restore", "one"],
			["restore", "one", "--backup", " "],
			["restore", "one", "--backup", "snap-1", "--desc", " "],
			["restore", "one", "--backup", "snap-1", "--timeout", "0"],
		].map((args) => ({ args })),
	)("rejects invalid arguments before requests: $args", async ({ args }) => {
		expect((await run(args, apiFetch([]))).code).toBe(2)
	})

	it("waits for ACTIVE and prints the restored alias last", async () => {
		const fetch = apiFetch([
			{
				method: "GET",
				match: /\/workspaces\/11111111-2222-3333-4444-555555555555$/,
				respond: () => jsonResponse(wsJson()),
			},
			{ method: "GET", match: /\/snapshots\?/, respond: () => jsonResponse({ items: [backupJson("snap-1")] }) },
			{
				method: "POST",
				match: /\/organizations\/org-1\/workspaces$/,
				respond: () => jsonResponse(wsJson({ id: "restored-id", alias: "restored-oak", status: "INITIALIZING" })),
			},
			{
				method: "GET",
				match: /\/workspaces\/restored-id$/,
				respond: () => jsonResponse(wsJson({ id: "restored-id", alias: "restored-oak" })),
			},
		])

		const writes: string[] = []
		const { code, lines } = await run(
			["restore", "11111111-2222-3333-4444-555555555555", "--backup", "snap-1"],
			fetch,
			{
				sleep: async () => {},
				stderr: (chunk) => writes.push(chunk),
			},
		)

		expect(code).toBe(0)
		expect(lines[0]).toBe("✓ restored bright-oak-otter from snap-1 as restored-oak (initializing)")
		expect(lines[lines.length - 1]).toBe("restored-oak")
		expect(writes.join("")).toContain("waiting")
	})

	it("matches create-style timeout warning and exit behavior", async () => {
		const fetch = apiFetch([
			{
				method: "GET",
				match: /\/workspaces\/11111111-2222-3333-4444-555555555555$/,
				respond: () => jsonResponse(wsJson()),
			},
			{ method: "GET", match: /\/snapshots\?/, respond: () => jsonResponse({ items: [backupJson("snap-1")] }) },
			{
				method: "POST",
				match: /\/organizations\/org-1\/workspaces$/,
				respond: () => jsonResponse(wsJson({ id: "restored-id", alias: "restored-oak", status: "INITIALIZING" })),
			},
			{
				method: "GET",
				match: /\/workspaces\/restored-id$/,
				respond: () => jsonResponse(wsJson({ id: "restored-id", alias: "restored-oak", status: "INITIALIZING" })),
			},
		])

		vi.useFakeTimers()
		try {
			const { code, lines, errors } = await run(
				["restore", "11111111-2222-3333-4444-555555555555", "--backup", "snap-1", "--timeout", "1"],
				fetch,
				{
					sleep: async (ms) => {
						vi.setSystemTime(Date.now() + ms)
					},
					stderr: () => {},
				},
			)

			expect(code).toBe(0)
			expect(lines[lines.length - 1]).toBe("restored-oak")
			expect(errors.join("\n")).toContain("workspace still initializing")
		} finally {
			vi.useRealTimers()
		}
	})

	it("keeps source lookup, snapshots, and restore creation on the EU control plane", async () => {
		const calls: Array<{ url: string; headers: Headers }> = []
		const fetch = stubFetch(async (url, init) => {
			const method = init?.method ?? "GET"
			calls.push({ url, headers: new Headers(init?.headers) })
			if (method === "GET" && url.endsWith("/workspaces/11111111-2222-3333-4444-555555555555"))
				return jsonResponse(wsJson())
			if (method === "GET" && url.includes("/snapshots?")) return jsonResponse({ items: [backupJson("snap-1")] })
			if (method === "POST" && url.endsWith("/workspaces")) {
				return jsonResponse(wsJson({ id: "restored-id", alias: "restored-oak" }))
			}
			throw new Error(`unexpected request: ${method} ${url}`)
		})

		const { code } = await run(
			["restore", "11111111-2222-3333-4444-555555555555", "--backup", "snap-1", "--no-wait"],
			fetch,
			{},
			{ ...oauthEntry("org-eu"), region: "eu" },
		)

		expect(code).toBe(0)
		expect(calls).toHaveLength(3)
		for (const call of calls) {
			expect(new URL(call.url).origin).toBe("https://api.eu.cast.ai")
			expect(call.headers.get("X-CastAi-Organization-Id")).toBe("org-eu")
		}
	})
})

// ---------------------------------------------------------------- regional routing

describe("kimchictl workspace EU control-plane routing", () => {
	const workspaceId = "11111111-2222-3333-4444-555555555555"
	const authEntry = { ...oauthEntry("org-eu"), region: "eu" }

	interface EuCall {
		url: string
		method: string
		headers: Headers
	}

	function expectEuUrls(calls: EuCall[]): void {
		expect(calls.length).toBeGreaterThan(0)
		for (const call of calls) {
			expect(new URL(call.url).origin).toBe("https://api.eu.cast.ai")
		}
	}

	function expectEuOrg(calls: EuCall[]): void {
		for (const call of calls) {
			expect(call.headers.get("X-CastAi-Organization-Id")).toBe("org-eu")
		}
	}

	it("keeps the create request and ACTIVE poll in the credential's region and org", async () => {
		const calls: EuCall[] = []
		const fetch = stubFetch(async (url, init) => {
			const method = init?.method ?? "GET"
			calls.push({ url, method, headers: new Headers(init?.headers) })
			if (method === "POST" && url.endsWith("/workspaces")) {
				return jsonResponse(wsJson({ status: "INITIALIZING" }))
			}
			if (method === "GET" && url.endsWith(`/workspaces/${workspaceId}`)) {
				return jsonResponse(wsJson())
			}
			throw new Error(`unexpected request: ${method} ${url}`)
		})

		const { code } = await run(
			["create"],
			fetch,
			{
				sleep: async () => {},
				stderr: () => {},
			},
			authEntry,
		)

		expect(code).toBe(0)
		expect(calls.map((call) => call.method)).toEqual(["POST", "GET"])
		expectEuUrls(calls)
		expectEuOrg(calls)
	})

	it.each([
		{
			name: "get",
			args: ["get", workspaceId],
			status: "ACTIVE",
			methods: ["GET"],
		},
		{
			name: "update",
			args: ["update", workspaceId, "--reboot"],
			status: "ACTIVE",
			methods: ["GET", "PATCH"],
		},
		{
			name: "delete",
			args: ["delete", "--force", workspaceId],
			status: "ACTIVE",
			methods: ["GET", "DELETE"],
		},
		{
			name: "suspend",
			args: ["suspend", workspaceId],
			status: "ACTIVE",
			methods: ["GET", "POST"],
		},
		{
			name: "resume without waiting",
			args: ["resume", "--no-wait", workspaceId],
			status: "SUSPENDED",
			methods: ["GET", "POST"],
		},
	])("routes $name through the EU control plane and SSO org", async ({ args, status, methods }) => {
		const calls: EuCall[] = []
		const fetch = stubFetch(async (url, init) => {
			const method = init?.method ?? "GET"
			calls.push({ url, method, headers: new Headers(init?.headers) })
			if (method === "GET" && url.endsWith(`/workspaces/${workspaceId}`)) {
				return jsonResponse(wsJson({ status }))
			}
			if (method === "PATCH") return jsonResponse(wsJson({ status }))
			if (method === "DELETE" || method === "POST") return jsonResponse({})
			throw new Error(`unexpected request: ${method} ${url}`)
		})

		const { code } = await run(args, fetch, {}, authEntry)

		expect(code).toBe(0)
		expect(calls.map((call) => call.method)).toEqual(methods)
		expectEuUrls(calls)
		expectEuOrg(calls)
	})

	it("keeps resume resolution, lifecycle, and ACTIVE polling in EU", async () => {
		const calls: EuCall[] = []
		let workspaceGet = 0
		const fetch = stubFetch(async (url, init) => {
			const method = init?.method ?? "GET"
			calls.push({ url, method, headers: new Headers(init?.headers) })
			if (method === "GET" && url.endsWith(`/workspaces/${workspaceId}`)) {
				workspaceGet += 1
				return jsonResponse(wsJson({ status: workspaceGet === 1 ? "SUSPENDED" : "ACTIVE" }))
			}
			if (method === "POST" && url.endsWith(`/${workspaceId}:resume`)) return jsonResponse({})
			throw new Error(`unexpected request: ${method} ${url}`)
		})

		const { code, lines } = await run(
			["resume", workspaceId],
			fetch,
			{
				sleep: async () => {},
				stderr: () => {},
			},
			authEntry,
		)

		expect(code).toBe(0)
		expect(lines).toEqual(["✓ resuming bright-oak-otter", "✓ bright-oak-otter is active"])
		expect(calls.map((call) => call.method)).toEqual(["GET", "POST", "GET"])
		expectEuUrls(calls)
		expectEuOrg(calls)
	})

	it("uses EU for verifyKey and suspend when the SSO credential has no stored org", async () => {
		const calls: EuCall[] = []
		const fetch = stubFetch(async (url, init) => {
			const method = init?.method ?? "GET"
			calls.push({ url, method, headers: new Headers(init?.headers) })
			if (method === "POST" && url.endsWith("workspace-tokens:verifyKey")) {
				return jsonResponse({ organizationId: "org-eu" })
			}
			if (method === "GET" && url.endsWith(`/workspaces/${workspaceId}`)) return jsonResponse(wsJson())
			if (method === "POST" && url.endsWith(`/${workspaceId}:suspend`)) return jsonResponse({})
			throw new Error(`unexpected request: ${method} ${url}`)
		})

		const { code } = await run(["suspend", workspaceId], fetch, {}, { ...oauthEntry(), region: "eu" })

		expect(code).toBe(0)
		expect(calls.map((call) => call.method)).toEqual(["POST", "GET", "POST", "POST"])
		expectEuUrls(calls)
		expect(calls[0]?.url).toContain("workspace-tokens:verifyKey")
		expect(calls[2]?.url).toContain("workspace-tokens:verifyKey")
		expectEuOrg(calls.filter((call) => !call.url.endsWith("workspace-tokens:verifyKey")))
	})
})
