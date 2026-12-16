import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	captureConsole,
	cleanupTempDirs,
	jsonResponse,
	makeTempDir,
	stubAgentDirEnv,
	stubFetch,
} from "../test-support.js"
import { guardCommand } from "./guard.js"
import { runTemplates, type TemplatesDeps } from "./templates.js"

const guardedTemplates = guardCommand(runTemplates)

let agentDir: string

beforeEach(() => {
	agentDir = makeTempDir()
	stubAgentDirEnv(agentDir)
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ "kimchi-dev": { type: "api_key", key: "key-1" } }))
})

function useEuAuth(): void {
	writeFileSync(
		join(agentDir, "auth.json"),
		JSON.stringify({
			"kimchi-dev": {
				type: "oauth",
				access: "sso-token",
				refresh: "refresh-token",
				expires: Date.now() + 3_600_000,
				region: "eu",
				tokenUrl: "https://identity.example.test/token",
				clientId: "client-id",
				orgId: "org-eu",
			},
		}),
	)
}

afterEach(() => {
	cleanupTempDirs()
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
})

const TEMPLATE_JSON = {
	id: "aaaa1111-2222-3333-4444-555555555555",
	organizationId: "org-1",
	name: "rust",
	description: "Rust workspace",
	spec: {
		resources: { cpu: "2", memory: "4Gi", pvcSize: "20Gi" },
		dependencies: ["jq", "node@22"],
		egressPolicy: {
			denyByDefault: true,
			allowed: ["*.github.com"],
			denied: ["blocked.example.com:443"],
		},
		initScript: "echo hi",
		files: { ".config/example.json": '{"enabled":true}' },
		archiveRetention: "2592000s",
	},
	createdBy: "user-1",
	updatedBy: "user-1",
	createTime: "2026-01-01T00:00:00Z",
	updateTime: "2026-01-01T00:00:00Z",
}

const RUST_GO_TEMPLATE = {
	...TEMPLATE_JSON,
	id: "bbbb1111-2222-3333-4444-555555555555",
	name: "rust-go",
}

function templateFetch(items: unknown[]): typeof globalThis.fetch {
	return stubFetch(async (url, init) => {
		if (url.endsWith("workspace-tokens:verifyKey")) return jsonResponse({ organizationId: "org-1" })
		if (init?.method === "POST" && url.endsWith("/workspace-templates")) return jsonResponse(items[0])
		if (url.includes("workspace-templates?")) return jsonResponse({ items })
		if (url.endsWith("/workspace-templates/aaaa1111-2222-3333-4444-555555555555")) {
			return jsonResponse(items[0])
		}
		throw new Error(`unexpected: ${init?.method ?? "GET"} ${url}`)
	}) as typeof globalThis.fetch
}

interface TemplateCall {
	method: string
	url: string
	body?: unknown
}

function recordedTemplateFetch(
	items: unknown[],
	calls: TemplateCall[],
	options: { patchStatus?: number } = {},
): typeof globalThis.fetch {
	const baseFetch = templateFetch(items)
	return stubFetch(async (url, init) => {
		const method = init?.method ?? "GET"
		const rawBody = init?.body
		calls.push({
			method,
			url,
			...(typeof rawBody === "string" ? { body: JSON.parse(rawBody) as unknown } : {}),
		})
		if (method === "PATCH" && options.patchStatus !== undefined) {
			return jsonResponse({ message: "update failed" }, options.patchStatus)
		}
		return baseFetch(url, init)
	})
}

function patchBody(calls: TemplateCall[]): unknown {
	return calls.find((call) => call.method === "PATCH")?.body
}

function omit<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
	const copy = { ...value }
	copy[key] = undefined as T[K]
	return copy
}

async function run(
	args: string[],
	fetch: typeof globalThis.fetch,
	deps: TemplatesDeps = {},
): Promise<{ code: number; lines: string[]; errors: string[] }> {
	const { lines, errors } = captureConsole()
	const code = await guardedTemplates(args, { color: false, fetch, ...deps })
	return { code, lines, errors }
}

describe("kimchictl templates (top-level)", () => {
	it("prints group usage on help / missing verb", async () => {
		const { code, lines } = await run(["help"], templateFetch([]))
		expect(code).toBe(0)
		expect(lines[0]).toContain("kimchictl templates <verb>")
	})

	it("renders the template table", async () => {
		const { code, lines } = await run(["list"], templateFetch([TEMPLATE_JSON]), {
			now: () => new Date("2026-01-01T03:00:00Z"),
		})
		expect(code).toBe(0)
		const table = lines[0]?.split("\n") ?? []
		expect(table[0]).toMatch(/^NAME\s+DESCRIPTION\s+CPU\s+MEMORY\s+STORAGE\s+AGE$/)
		expect(table[1]).toMatch(/^rust\s+Rust workspace\s+2\s+4Gi\s+20Gi\s+3h$/)
	})

	it("renders json output", async () => {
		const { code, lines } = await run(["list", "--output", "json"], templateFetch([TEMPLATE_JSON]))
		expect(code).toBe(0)
		const parsed = JSON.parse(lines.join(""))
		expect(parsed[0]).toMatchObject({ name: "rust", description: "Rust workspace", spec: TEMPLATE_JSON.spec })
	})

	it("renders the template detail card by name", async () => {
		const { code, lines } = await run(["get", "rust"], templateFetch([TEMPLATE_JSON]), {
			now: () => new Date("2026-01-01T03:00:00Z"),
		})
		expect(code).toBe(0)
		const text = lines.join("\n")
		expect(text).toContain("rust  template")
		expect(text).toContain("Rust workspace")
		expect(text).toContain("deps  jq, node@22")
		expect(text).toContain("egress  allow: *.github.com")
	})

	it("keeps unique prefix lookup for get while rejecting ambiguous prefixes", async () => {
		const unique = await run(["get", "ru"], templateFetch([TEMPLATE_JSON]))
		const ambiguous = await run(["get", "ru"], templateFetch([TEMPLATE_JSON, RUST_GO_TEMPLATE]))

		expect(unique.code).toBe(0)
		expect(unique.lines.join("\n")).toContain("rust  template")
		expect(ambiguous.code).toBe(1)
		expect(ambiguous.errors.join("\n")).toContain("Multiple workspace templates match")
	})

	it("resolves by UUID without listing", async () => {
		const fetch = templateFetch([TEMPLATE_JSON])
		const calls: string[] = []
		const trackedFetch = stubFetch(async (url, init) => {
			calls.push(url)
			return fetch(url, init)
		}) as typeof globalThis.fetch

		const { code } = await run(["get", "aaaa1111-2222-3333-4444-555555555555"], trackedFetch)
		expect(code).toBe(0)
		expect(calls.some((u) => u.includes("workspace-templates?"))).toBe(false)
	})

	it("errors on unknown template", async () => {
		const { code, errors } = await run(["get", "nope"], templateFetch([]))
		expect(code).toBe(1)
		expect(errors[0]).toContain('No workspace template matches "nope"')
	})

	it("rejects unknown verbs and bad output", async () => {
		expect((await run(["frobnicate"], templateFetch([]))).code).toBe(2)
		expect((await run(["list", "--output", "yaml"], templateFetch([]))).code).toBe(2)
	})
})

describe("kimchictl templates delete", () => {
	it("deletes after an affirmative confirmation that explains the consequences", async () => {
		const calls: TemplateCall[] = []
		const questions: string[] = []

		const { code, lines } = await run(
			["delete", "rust"],
			recordedTemplateFetch([TEMPLATE_JSON, RUST_GO_TEMPLATE], calls),
			{
				confirm: async (question) => {
					questions.push(question)
					return true
				},
			},
		)

		expect(code).toBe(0)
		expect(lines).toEqual(["✓ deleted template rust"])
		expect(questions).toEqual([
			'Delete template "rust"? This cannot be undone; existing workspaces are not affected. [y/N] ',
		])
		expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(1)
	})

	it("--force deletes by UUID without prompting", async () => {
		const calls: TemplateCall[] = []
		const confirm = vi.fn(async () => true)

		const { code } = await run(["delete", "--force", TEMPLATE_JSON.id], recordedTemplateFetch([TEMPLATE_JSON], calls), {
			confirm,
		})

		expect(code).toBe(0)
		expect(confirm).not.toHaveBeenCalled()
		expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(1)
		expect(calls.some((call) => call.url.includes("workspace-templates?"))).toBe(false)
	})

	it("declined confirmation sends no DELETE", async () => {
		const calls: TemplateCall[] = []

		const { code, lines } = await run(["delete", "rust"], recordedTemplateFetch([TEMPLATE_JSON], calls), {
			confirm: async () => false,
		})

		expect(code).toBe(0)
		expect(lines).toEqual(["Aborted."])
		expect(calls.some((call) => call.method === "DELETE")).toBe(false)
	})

	it("requires --force when non-interactive and sends no DELETE", async () => {
		const calls: TemplateCall[] = []

		const { code, errors } = await run(["delete", "rust"], recordedTemplateFetch([TEMPLATE_JSON], calls), {
			interactive: false,
		})

		expect(code).toBe(1)
		expect(errors.join("\n")).toContain("--force")
		expect(calls.some((call) => call.method === "DELETE")).toBe(false)
	})

	it("does not DELETE unknown or unique prefix references, including with --force", async () => {
		const confirm = vi.fn(async () => true)

		for (const ref of ["nope", "ru"]) {
			const calls: TemplateCall[] = []
			const result = await run(["delete", "--force", ref], recordedTemplateFetch([TEMPLATE_JSON], calls), {
				confirm,
			})

			expect(result.code).toBe(1)
			expect(result.errors.join("\n")).toContain(`No workspace template matches "${ref}"`)
			expect(calls.some((call) => call.method === "DELETE")).toBe(false)
		}
		expect(confirm).not.toHaveBeenCalled()
	})

	it("validates positionals and documents the command", async () => {
		expect((await run(["delete"], templateFetch([]))).code).toBe(2)
		expect((await run(["delete", "rust", "go"], templateFetch([]))).code).toBe(2)

		const { code, lines } = await run(["delete", "--help"], templateFetch([]))
		expect(code).toBe(0)
		expect(lines.join("\n")).toContain("existing workspaces")
		expect(lines.join("\n")).toContain("--force")
	})
})

describe("kimchictl templates create", () => {
	it("accepts a description containing spaces", async () => {
		const calls: TemplateCall[] = []

		const { code, errors } = await run(
			["create", "--name", "rust", "--desc", "Rust development workspace"],
			recordedTemplateFetch([TEMPLATE_JSON], calls),
		)

		expect(code, errors.join("\n")).toBe(0)
		expect(calls).toHaveLength(2) // verifyKey and create; both use POST
		expect(calls.at(-1)).toMatchObject({
			method: "POST",
			url: expect.stringMatching(/\/workspace-templates$/),
			body: { name: "rust", description: "Rust development workspace" },
		})
	})

	it("rejects stray positionals with a description before any API request", async () => {
		const calls: TemplateCall[] = []

		const { code, errors } = await run(
			["create", "--name", "rust", "--desc", "Rust", "development", "workspace"],
			recordedTemplateFetch([TEMPLATE_JSON], calls),
		)

		expect(code).toBe(2)
		expect(errors.join("\n")).toContain("unexpected positional argument")
		expect(calls).toEqual([])
	})

	it("still rejects stray positionals without a description", async () => {
		expect((await run(["create", "--name", "rust", "unexpected"], templateFetch([]))).code).toBe(2)
	})

	it("creates from a valid --file payload", async () => {
		const file = join(agentDir, "create.json")
		const input = { name: "rust", description: "From file", spec: { dependencies: ["jq"] } }
		writeFileSync(file, JSON.stringify(input))
		const calls: TemplateCall[] = []

		const { code, errors } = await run(["create", "--file", file], recordedTemplateFetch([TEMPLATE_JSON], calls))

		expect(code, errors.join("\n")).toBe(0)
		expect(calls.at(-1)).toMatchObject({ method: "POST", body: input })
	})

	it("documents multi-word descriptions in help", async () => {
		const { code, lines } = await run(["create", "--help"], templateFetch([]))
		expect(code).toBe(0)
		expect(lines.join("\n")).toContain("quote text containing spaces")
	})

	it("keeps --files edit-only", async () => {
		const calls: TemplateCall[] = []

		const { code, errors } = await run(
			["create", "--name", "rust", "--files", ".config/app.json=app.json"],
			recordedTemplateFetch([TEMPLATE_JSON], calls),
		)

		expect(code).toBe(2)
		expect(errors.join("\n")).toContain("--files")
		expect(calls).toEqual([])
	})
})

describe("kimchictl template JSON file handling", () => {
	it.each(["edit", "create"])("%s sanitizes malformed JSON without exposing its contents", async (verb) => {
		const file = join(agentDir, `${verb}-malformed.json`)
		const marker = "HARMLESS_FILE_MARKER"
		writeFileSync(file, `{"name": ${marker}\u001b[31m}`)
		const args = verb === "edit" ? ["edit", TEMPLATE_JSON.id, "--file", file] : ["create", "--file", file]
		const calls: TemplateCall[] = []

		const { code, errors } = await run(args, recordedTemplateFetch([TEMPLATE_JSON], calls))
		const errorOutput = errors.join("\n")

		expect(code).toBe(2)
		expect(errors).toEqual([`kimchictl templates ${verb}: --file: invalid JSON`])
		expect(errorOutput).not.toContain(marker)
		expect(errorOutput).not.toContain("\u001b")
		expect(calls).toEqual([])
	})

	it.each(["edit", "create"])("%s reports unreadable files separately from malformed JSON", async (verb) => {
		const file = join(agentDir, `${verb}-missing.json`)
		const args = verb === "edit" ? ["edit", TEMPLATE_JSON.id, "--file", file] : ["create", "--file", file]
		const calls: TemplateCall[] = []

		const { code, errors } = await run(args, recordedTemplateFetch([TEMPLATE_JSON], calls))

		expect(code).toBe(2)
		expect(errors).toEqual([`kimchictl templates ${verb}: --file: cannot read ${file}`])
		expect(calls).toEqual([])
	})
})

describe("kimchictl templates edit", () => {
	it("merges a description containing spaces while preserving the complete stored spec", async () => {
		const calls: TemplateCall[] = []

		const { code, lines } = await run(
			["edit", TEMPLATE_JSON.id, "--desc", "Rust development workspace"],
			recordedTemplateFetch([TEMPLATE_JSON], calls),
		)

		expect(code).toBe(0)
		expect(lines).toEqual(["✓ updated template rust"])
		expect(patchBody(calls)).toEqual({
			name: TEMPLATE_JSON.name,
			description: "Rust development workspace",
			spec: TEMPLATE_JSON.spec,
		})
	})

	it("rejects extra positionals with a description before any API request", async () => {
		const calls: TemplateCall[] = []

		const { code, errors } = await run(
			["edit", "rust", "--desc", "Updated", "unexpected"],
			recordedTemplateFetch([TEMPLATE_JSON], calls),
		)

		expect(code).toBe(2)
		expect(errors.join("\n")).toContain("expected exactly one template name or ID")
		expect(calls).toEqual([])
	})

	it("replaces list fields and updates resources and egress without dropping other values", async () => {
		const calls: TemplateCall[] = []

		const { code } = await run(
			[
				"edit",
				"rust",
				"--cpu",
				"500m",
				"--dep",
				"python",
				"--dep",
				"uv",
				"--egress-allow",
				"api.example.com:443",
				"--egress-deny",
				"blocked.example.net",
				"--egress-default-allow",
				"--init-script",
				"echo updated",
			],
			recordedTemplateFetch([TEMPLATE_JSON], calls),
		)

		expect(code).toBe(0)
		expect(patchBody(calls)).toEqual({
			name: "rust",
			description: "Rust workspace",
			spec: {
				...TEMPLATE_JSON.spec,
				resources: { ...TEMPLATE_JSON.spec.resources, cpu: "500m" },
				dependencies: ["python", "uv"],
				egressPolicy: {
					denyByDefault: false,
					allowed: ["api.example.com:443"],
					denied: ["blocked.example.net"],
				},
				initScript: "echo updated",
			},
		})
	})

	it.each([
		{ flag: "--egress-allow", label: "empty", entries: [""] },
		{ flag: "--egress-allow", label: "whitespace", entries: ["   "] },
		{ flag: "--egress-allow", label: "mixed", entries: ["api.example.com", ""] },
		{ flag: "--egress-deny", label: "empty", entries: [""] },
		{ flag: "--egress-deny", label: "whitespace", entries: ["\t "] },
		{ flag: "--egress-deny", label: "mixed", entries: ["blocked.example.com", ""] },
	])("rejects empty or whitespace-only egress destinations for $flag: $label", async ({ flag, entries }) => {
		const calls: TemplateCall[] = []
		const args = ["edit", TEMPLATE_JSON.id]
		for (const entry of entries) args.push(flag, entry)

		const { code, errors } = await run(args, recordedTemplateFetch([TEMPLATE_JSON], calls))

		expect(code).toBe(2)
		expect(errors.join("\n")).toContain(`${flag} requires non-empty destinations`)
		expect(calls).toEqual([])
	})

	it("can restore deny-by-default while preserving both egress lists", async () => {
		const initial = {
			...TEMPLATE_JSON,
			spec: {
				...TEMPLATE_JSON.spec,
				egressPolicy: { ...TEMPLATE_JSON.spec.egressPolicy, denyByDefault: false },
			},
		}
		const calls: TemplateCall[] = []

		const { code } = await run(
			["edit", TEMPLATE_JSON.id, "--egress-default-deny"],
			recordedTemplateFetch([initial], calls),
		)

		expect(code).toBe(0)
		expect(patchBody(calls)).toEqual({
			name: "rust",
			description: "Rust workspace",
			spec: {
				...initial.spec,
				egressPolicy: { ...initial.spec.egressPolicy, denyByDefault: true },
			},
		})
	})

	it("reads an init script from @file verbatim", async () => {
		const script = "#!/bin/sh\necho one\n\necho two\n"
		const scriptPath = join(agentDir, "init.sh")
		writeFileSync(scriptPath, script)
		const calls: TemplateCall[] = []

		const { code } = await run(
			["edit", TEMPLATE_JSON.id, "--init-script", `@${scriptPath}`],
			recordedTemplateFetch([TEMPLATE_JSON], calls),
		)

		expect(code).toBe(0)
		expect(patchBody(calls)).toEqual({
			name: "rust",
			description: "Rust workspace",
			spec: { ...TEMPLATE_JSON.spec, initScript: script },
		})
	})

	it("merges repeated --files entries while preserving other files and verbatim content", async () => {
		const initial = {
			...TEMPLATE_JSON,
			spec: {
				...TEMPLATE_JSON.spec,
				files: { ".config/example.json": "old\n", ".config/keep.txt": "keep\n" },
			},
		}
		const replacement = '{"enabled":false}\n'
		const script = "#!/bin/sh\necho one\n\necho two\n"
		const replacementPath = join(agentDir, "updated=config.json")
		const scriptPath = join(agentDir, "setup.sh")
		writeFileSync(replacementPath, replacement)
		writeFileSync(scriptPath, script)
		const calls: TemplateCall[] = []

		const { code, errors } = await run(
			[
				"edit",
				TEMPLATE_JSON.id,
				"--files",
				`.config/example.json=${replacementPath}`,
				"--files",
				`scripts/setup.sh=${scriptPath}`,
			],
			recordedTemplateFetch([initial], calls),
		)

		expect(code, errors.join("\n")).toBe(0)
		expect(patchBody(calls)).toEqual({
			name: "rust",
			description: "Rust workspace",
			spec: {
				...initial.spec,
				files: {
					".config/keep.txt": "keep\n",
					".config/example.json": replacement,
					"scripts/setup.sh": script,
				},
			},
		})
	})

	it("uses the final --files value for duplicate sandbox paths", async () => {
		const firstPath = join(agentDir, "first.txt")
		const secondPath = join(agentDir, "second.txt")
		writeFileSync(firstPath, "first\n")
		writeFileSync(secondPath, "second\n")
		const calls: TemplateCall[] = []

		const { code, errors } = await run(
			[
				"edit",
				TEMPLATE_JSON.id,
				"--files",
				`.config/example.json=${firstPath}`,
				"--files",
				`.config/example.json=${secondPath}`,
			],
			recordedTemplateFetch([TEMPLATE_JSON], calls),
		)

		expect(code, errors.join("\n")).toBe(0)
		expect(patchBody(calls)).toEqual({
			name: "rust",
			description: "Rust workspace",
			spec: {
				...TEMPLATE_JSON.spec,
				files: { ...TEMPLATE_JSON.spec.files, ".config/example.json": "second\n" },
			},
		})
	})

	it.each([
		{ label: "a missing separator", argument: ".config/app.json" },
		{ label: "an empty sandbox path", argument: "=./app.json" },
		{ label: "an empty local path", argument: ".config/app.json=" },
		{ label: "a whitespace sandbox path", argument: "  =./app.json" },
		{ label: "a whitespace local path", argument: ".config/app.json=  " },
	])("rejects --files with $label before any API request", async ({ argument }) => {
		const calls: TemplateCall[] = []

		const { code, errors } = await run(
			["edit", TEMPLATE_JSON.id, "--files", argument],
			recordedTemplateFetch([TEMPLATE_JSON], calls),
		)

		expect(code).toBe(2)
		expect(errors).toEqual(["kimchictl templates edit: --files requires <sandbox-path>=<local-path>"])
		expect(calls).toEqual([])
	})

	it("sanitizes unreadable --files errors and sends no API requests", async () => {
		const marker = "HARMLESS_FILE_MARKER"
		const validPath = join(agentDir, "valid.txt")
		const missingPath = join(agentDir, "missing.txt")
		writeFileSync(validPath, marker)
		const calls: TemplateCall[] = []

		const { code, errors } = await run(
			[
				"edit",
				TEMPLATE_JSON.id,
				"--files",
				`.config/valid.txt=${validPath}`,
				"--files",
				`.config/missing.txt=${missingPath}`,
			],
			recordedTemplateFetch([TEMPLATE_JSON], calls),
		)

		expect(code).toBe(2)
		expect(errors).toEqual([`kimchictl templates edit: --files: cannot read ${missingPath}`])
		expect(errors.join("\n")).not.toContain(marker)
		expect(calls).toEqual([])
	})

	it("rejects invalid UTF-8 --files content before any API request", async () => {
		const file = join(agentDir, "invalid-utf8.txt")
		writeFileSync(file, Buffer.from([0x66, 0x80]))
		const calls: TemplateCall[] = []

		const { code, errors } = await run(
			["edit", TEMPLATE_JSON.id, "--files", `.config/example.json=${file}`],
			recordedTemplateFetch([TEMPLATE_JSON], calls),
		)

		expect(code).toBe(2)
		expect(errors).toEqual([`kimchictl templates edit: --files: cannot read ${file}`])
		expect(calls).toEqual([])
	})

	it("preserves a UTF-8 BOM in --files content", async () => {
		const file = join(agentDir, "bom.txt")
		const contents = '\uFEFF{"enabled":true}'
		writeFileSync(file, Buffer.from(contents, "utf-8"))
		const calls: TemplateCall[] = []

		const { code, errors } = await run(
			["edit", TEMPLATE_JSON.id, "--files", `.config/example.json=${file}`],
			recordedTemplateFetch([TEMPLATE_JSON], calls),
		)

		expect(code, errors.join("\n")).toBe(0)
		expect(patchBody(calls)).toEqual({
			name: TEMPLATE_JSON.name,
			description: TEMPLATE_JSON.description,
			spec: {
				...TEMPLATE_JSON.spec,
				files: { ...TEMPLATE_JSON.spec.files, ".config/example.json": contents },
			},
		})
	})

	it("clears a description explicitly", async () => {
		const calls: TemplateCall[] = []

		const { code } = await run(
			["edit", TEMPLATE_JSON.id, "--clear-desc"],
			recordedTemplateFetch([TEMPLATE_JSON], calls),
		)

		expect(code).toBe(0)
		expect(patchBody(calls)).toEqual({ name: "rust", description: "", spec: TEMPLATE_JSON.spec })
	})

	it.each([
		{
			flag: "--clear-cpu",
			expectedSpec: { ...TEMPLATE_JSON.spec, resources: omit(TEMPLATE_JSON.spec.resources, "cpu") },
		},
		{
			flag: "--clear-memory",
			expectedSpec: { ...TEMPLATE_JSON.spec, resources: omit(TEMPLATE_JSON.spec.resources, "memory") },
		},
		{
			flag: "--clear-storage",
			expectedSpec: { ...TEMPLATE_JSON.spec, resources: omit(TEMPLATE_JSON.spec.resources, "pvcSize") },
		},
		{ flag: "--clear-deps", expectedSpec: omit(TEMPLATE_JSON.spec, "dependencies") },
		{ flag: "--clear-egress", expectedSpec: omit(TEMPLATE_JSON.spec, "egressPolicy") },
		{ flag: "--clear-init-script", expectedSpec: omit(TEMPLATE_JSON.spec, "initScript") },
		{ flag: "--clear-files", expectedSpec: omit(TEMPLATE_JSON.spec, "files") },
		{ flag: "--clear-archive-retention", expectedSpec: omit(TEMPLATE_JSON.spec, "archiveRetention") },
	])("clears $flag without changing unrelated fields", async ({ flag, expectedSpec }) => {
		const calls: TemplateCall[] = []

		const { code } = await run(["edit", TEMPLATE_JSON.id, flag], recordedTemplateFetch([TEMPLATE_JSON], calls))

		expect(code).toBe(0)
		expect(patchBody(calls)).toEqual({ name: "rust", description: "Rust workspace", spec: expectedSpec })
	})

	it("omits an empty spec after every spec field is cleared", async () => {
		const calls: TemplateCall[] = []

		const { code } = await run(
			[
				"edit",
				TEMPLATE_JSON.id,
				"--clear-cpu",
				"--clear-memory",
				"--clear-storage",
				"--clear-deps",
				"--clear-egress",
				"--clear-init-script",
				"--clear-files",
				"--clear-archive-retention",
			],
			recordedTemplateFetch([TEMPLATE_JSON], calls),
		)

		expect(code).toBe(0)
		expect(patchBody(calls)).toEqual({ name: "rust", description: "Rust workspace" })
	})

	it("uses --file as full replacement and ignores output-only fields", async () => {
		const file = join(agentDir, "replacement.json")
		writeFileSync(
			file,
			JSON.stringify({
				id: "output-only-id-is-ignored",
				description: "Only the file values",
				spec: { dependencies: ["jq"] },
				updateTime: "2026-01-01T00:00:00Z",
			}),
		)
		const calls: TemplateCall[] = []

		const { code } = await run(
			["edit", TEMPLATE_JSON.id, "--file", file],
			recordedTemplateFetch([TEMPLATE_JSON], calls),
		)

		expect(code).toBe(0)
		expect(patchBody(calls)).toEqual({ description: "Only the file values", spec: { dependencies: ["jq"] } })
	})

	it("rejects an immutable-name mismatch before PATCH", async () => {
		const file = join(agentDir, "rename.json")
		writeFileSync(file, JSON.stringify({ name: "renamed", description: "Nope" }))
		const calls: TemplateCall[] = []

		const { code, errors } = await run(
			["edit", TEMPLATE_JSON.id, "--file", file],
			recordedTemplateFetch([TEMPLATE_JSON], calls),
		)

		expect(code).toBe(2)
		expect(errors.join("\n")).toContain("name is immutable")
		expect(calls.some((call) => call.method === "PATCH")).toBe(false)
	})

	it.each([
		{ label: "no changes", args: ["edit", TEMPLATE_JSON.id] },
		{ label: "set plus clear", args: ["edit", TEMPLATE_JSON.id, "--dep", "jq", "--clear-deps"] },
		{
			label: "both egress defaults",
			args: ["edit", TEMPLATE_JSON.id, "--egress-default-allow", "--egress-default-deny"],
		},
		{
			label: "clear plus set egress",
			args: ["edit", TEMPLATE_JSON.id, "--clear-egress", "--egress-allow", "example.com"],
		},
		{ label: "file plus inline flags", args: ["edit", TEMPLATE_JSON.id, "--file", "template.json", "--desc", "x"] },
		{
			label: "full file plus inline files",
			args: ["edit", TEMPLATE_JSON.id, "--file", "template.json", "--files", ".config/app.json=app.json"],
		},
		{
			label: "files plus clear files",
			args: ["edit", TEMPLATE_JSON.id, "--files", ".config/app.json=app.json", "--clear-files"],
		},
	])("rejects $label before any API request", async ({ args }) => {
		const calls: TemplateCall[] = []

		const { code } = await run(args, recordedTemplateFetch([TEMPLATE_JSON], calls))

		expect(code).toBe(2)
		expect(calls).toEqual([])
	})

	it("returns a usage error for an unreadable init-script file without PATCH", async () => {
		const calls: TemplateCall[] = []

		const { code, errors } = await run(
			["edit", TEMPLATE_JSON.id, "--init-script", "@does-not-exist.sh"],
			recordedTemplateFetch([TEMPLATE_JSON], calls),
		)

		expect(code).toBe(2)
		expect(errors.join("\n")).toContain("cannot read does-not-exist.sh")
		expect(calls.some((call) => call.method === "PATCH")).toBe(false)
	})

	it("propagates server errors without reporting success", async () => {
		const calls: TemplateCall[] = []

		const { code, lines, errors } = await run(
			["edit", TEMPLATE_JSON.id, "--desc", "Updated"],
			recordedTemplateFetch([TEMPLATE_JSON], calls, { patchStatus: 500 }),
		)

		expect(code).toBe(1)
		expect(lines).toEqual([])
		expect(errors.join("\n")).not.toHaveLength(0)
	})

	it("does not PATCH unknown or unique prefix references", async () => {
		for (const ref of ["nope", "ru"]) {
			const calls: TemplateCall[] = []
			const result = await run(["edit", ref, "--desc", "x"], recordedTemplateFetch([TEMPLATE_JSON], calls))

			expect(result.code).toBe(1)
			expect(result.errors.join("\n")).toContain(`No workspace template matches "${ref}"`)
			expect(calls.some((call) => call.method === "PATCH")).toBe(false)
		}
	})

	it("uses an exact name even when another template has it as a prefix", async () => {
		const calls: TemplateCall[] = []

		const { code } = await run(
			["edit", "rust", "--desc", "Updated"],
			recordedTemplateFetch([TEMPLATE_JSON, RUST_GO_TEMPLATE], calls),
		)

		expect(code).toBe(0)
		expect(calls.find((call) => call.method === "PATCH")?.url).toContain(TEMPLATE_JSON.id)
	})

	it("validates positionals and documents merge, replacement, and clearing", async () => {
		expect((await run(["edit"], templateFetch([]))).code).toBe(2)
		expect((await run(["edit", "rust", "go"], templateFetch([]))).code).toBe(2)

		const { code, lines } = await run(["edit", "--help"], templateFetch([]))
		expect(code).toBe(0)
		expect(lines.join("\n")).toContain("preserve unspecified fields")
		expect(lines.join("\n")).toContain("--file replaces")
		expect(lines.join("\n")).toContain("--clear-archive-retention")
		expect(lines.join("\n")).toContain("--files <path>=<src>")
	})
})

describe("kimchictl templates EU control-plane routing", () => {
	it.each([
		{ name: "list", args: ["list"], methods: ["GET"] },
		{ name: "get by name", args: ["get", "rust"], methods: ["GET"] },
		{ name: "get by UUID", args: ["get", TEMPLATE_JSON.id], methods: ["GET"] },
		{ name: "create", args: ["create", "--name", "rust"], methods: ["POST"] },
		{ name: "delete", args: ["delete", "--force", TEMPLATE_JSON.id], methods: ["GET", "DELETE"] },
		{ name: "edit", args: ["edit", TEMPLATE_JSON.id, "--desc", "Updated"], methods: ["GET", "PATCH"] },
	])("routes $name through the EU control plane and SSO org", async ({ args, methods: expectedMethods }) => {
		useEuAuth()
		const calls: Array<{ url: string; method: string; headers: Headers }> = []
		const fetch = stubFetch(async (url, init) => {
			const method = init?.method ?? "GET"
			calls.push({ url, method, headers: new Headers(init?.headers) })
			if (method === "GET" && url.includes("workspace-templates?")) {
				return jsonResponse({ items: [TEMPLATE_JSON] })
			}
			if (method === "GET" && url.endsWith(`/workspace-templates/${TEMPLATE_JSON.id}`)) {
				return jsonResponse(TEMPLATE_JSON)
			}
			if (method === "POST" && url.endsWith("/workspace-templates")) return jsonResponse(TEMPLATE_JSON)
			if (method === "PATCH" && url.endsWith(`/workspace-templates/${TEMPLATE_JSON.id}`)) {
				return jsonResponse(TEMPLATE_JSON)
			}
			if (method === "DELETE" && url.endsWith(`/workspace-templates/${TEMPLATE_JSON.id}`)) {
				return new Response(null, { status: 200 })
			}
			throw new Error(`unexpected request: ${method} ${url}`)
		})

		const { code } = await run(args, fetch)

		expect(code).toBe(0)
		expect(calls.map((call) => call.method)).toEqual(expectedMethods)
		for (const call of calls) {
			expect(new URL(call.url).origin).toBe("https://api.eu.cast.ai")
			expect(call.headers.get("Authorization")).toBe("Bearer sso-token")
			expect(call.headers.get("X-CastAi-Organization-Id")).toBe("org-eu")
		}
	})
})
