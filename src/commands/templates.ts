import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { apiOptionsForCredential } from "../api/options.js"
import { formatAge, formatBytes, formatMillicores } from "../api/resources.js"
import {
	AmbiguousTemplateError,
	type CreateTemplateInput,
	createWorkspaceTemplate,
	deleteWorkspaceTemplate,
	getWorkspaceTemplate,
	listWorkspaceTemplates,
	TemplateNotFoundError,
	type UpdateTemplateInput,
	updateWorkspaceTemplate,
	type WorkspaceTemplate,
	type WorkspaceTemplateOptions,
	type WorkspaceTemplateSpec,
} from "../api/templates.js"
import { resolveCredential } from "../auth/resolve.js"
import { type FlagValues, parseFlags, UsageError } from "./flags.js"
import { guardCommand } from "./guard.js"
import { confirm, isInteractive } from "./prompt.js"
import { formatTable } from "./table.js"

export interface TemplatesDeps {
	fetch?: typeof globalThis.fetch
	env?: NodeJS.ProcessEnv
	/** Override TTY interactivity detection (tests). */
	interactive?: boolean
	/** Confirmation override (tests). */
	confirm?: (question: string) => Promise<boolean>
	/** Clock override for deterministic AGE columns (tests). */
	now?: () => Date
	/** ANSI colors on stdout (tests); defaults to stdout being a TTY. */
	color?: boolean
}

const TEMPLATES_USAGE = `Usage:
  kimchictl templates <verb> [options]

Verbs:
  list    List workspace templates  (alias: ls)
  get     Show template details
  create  Create a workspace template
  edit    Edit a workspace template
  delete  Delete a workspace template

Options:
  --help   Show this help`

const CREATE_USAGE = `Usage:
  kimchictl templates create [options]

Create a template from a JSON file or from inline flags (not both).

File:
  --file <path>           Read the full template from a JSON file
                          (same shape as 'templates get --output json')

Inline:
  --name <name>           Template name (required, immutable, lowercase)
  --desc <text>           Description; quote text containing spaces
  --cpu <qty>              CPU request (e.g. "500m", "2")
  --memory <qty>           Memory request (e.g. "1Gi", "512Mi")
  --storage <qty>          PVC size (e.g. "20Gi")
  --dep <tool>             CLI tool to install (repeatable, e.g. --dep jq --dep node@22)
  --egress-allow <dest>   Allow egress destination (repeatable)
  --egress-deny <dest>    Deny egress destination (repeatable)
  --egress-default-allow  Default-allow egress (instead of deny-by-default)
  --init-script <script>  Boot script (or @file to read from file)

  --help                  Show this help`

const EDIT_USAGE = `Usage:
  kimchictl templates edit <name-or-id> [options]

Inline flags preserve unspecified fields. --file replaces the complete definition.
The backend update operation always sends a full replacement.

File (full replacement):
  --file, -f <path>        Read editable fields from a JSON file
                           (same shape as 'templates get --output json')

Inline (merged with current values):
  --desc <text>            Description
  --cpu <qty>              CPU request (e.g. "500m", "2")
  --memory <qty>           Memory request (e.g. "1Gi", "512Mi")
  --storage <qty>          PVC size (e.g. "20Gi")
  --dep <tool>             Replace dependencies (repeatable)
  --egress-allow <dest>    Replace allowed egress destinations (repeatable)
  --egress-deny <dest>     Replace denied egress destinations (repeatable)
  --egress-default-allow  Allow egress by default
  --egress-default-deny   Deny egress by default
  --init-script <script>  Boot script (or @file to read from file)
  --files <path>=<src>   Add/replace file from local path (repeatable)

Clear fields:
  --clear-desc
  --clear-cpu
  --clear-memory
  --clear-storage
  --clear-deps
  --clear-egress
  --clear-init-script
  --clear-files
  --clear-archive-retention

  --help                  Show this help`

/** `kimchictl templates <verb> …` — manage workspace templates. */
export async function runTemplates(args: string[], deps: TemplatesDeps = {}): Promise<number> {
	const [verb, ...rest] = args
	switch (verb) {
		case "list":
		case "ls":
			return runTemplatesList(rest, deps)
		case "get":
			return runTemplatesGet(rest, deps)
		case "create":
			return runTemplatesCreate(rest, deps)
		case "edit":
			return runTemplatesEdit(rest, deps)
		case "delete":
			return runTemplatesDelete(rest, deps)
		case "help":
		case "--help":
		case "-h":
			console.log(TEMPLATES_USAGE)
			return 0
		case undefined:
			console.error(TEMPLATES_USAGE)
			return 2
		default:
			console.error(`kimchictl templates: unknown verb "${verb}"`)
			console.error(TEMPLATES_USAGE)
			return 2
	}
}

async function runTemplatesList(args: string[], deps: TemplatesDeps): Promise<number> {
	const { values, positionals } = parseFlags("templates list", args, {
		output: { type: "string", short: "o", default: "table" },
	})
	if (values.help) {
		console.log(`Usage:
  kimchictl templates list [options]

Options:
  --output <format>   Output format: table | json (default: table)
  --help              Show this help`)
		return 0
	}
	if (positionals.length > 0) {
		throw new UsageError("kimchictl templates list: unexpected positional argument")
	}
	if (values.output !== "json" && values.output !== "table") {
		throw new UsageError(
			`kimchictl templates list: unsupported --output "${String(values.output)}" (expected table|json)`,
		)
	}

	const credential = await resolveCredential(deps.env)
	const templates = await listWorkspaceTemplates(
		credential.bearer,
		apiOptionsForCredential(credential, { fetch: deps.fetch }),
	)

	if (values.output === "json") {
		console.log(JSON.stringify(templates.map(serializeTemplate), null, 2))
		return 0
	}

	const now = deps.now?.() ?? new Date()
	const rows = templates.map((t) => [
		t.name || t.id.slice(0, 12),
		t.description.length > 40 ? `${t.description.slice(0, 37)}…` : t.description || "-",
		formatMillicores(t.spec?.resources?.cpu ? parseQuantity(t.spec.resources.cpu) : undefined),
		formatBytes(t.spec?.resources?.memory ? parseByteQuantity(t.spec.resources.memory) : undefined),
		formatBytes(t.spec?.resources?.pvcSize ? parseByteQuantity(t.spec.resources.pvcSize) : undefined),
		formatAge(t.createTime, now),
	])
	console.log(formatTable(["NAME", "DESCRIPTION", "CPU", "MEMORY", "STORAGE", "AGE"], rows))
	return 0
}

async function runTemplatesGet(args: string[], deps: TemplatesDeps): Promise<number> {
	const { values, positionals } = parseFlags("templates get", args, {
		output: { type: "string", short: "o", default: "text" },
	})
	if (values.help) {
		console.log(`Usage:
  kimchictl templates get <name-or-id> [options]

Options:
  --output <format>   Output format: text | json (default: text)
  --help              Show this help`)
		return 0
	}
	if (positionals.length !== 1) {
		throw new UsageError("kimchictl templates get: expected exactly one template name or ID")
	}
	if (values.output !== "json" && values.output !== "text") {
		throw new UsageError(
			`kimchictl templates get: unsupported --output "${String(values.output)}" (expected text|json)`,
		)
	}

	const credential = await resolveCredential(deps.env)
	const apiOptions = apiOptionsForCredential(credential, { fetch: deps.fetch })
	const template = await resolveWorkspaceTemplate(credential.bearer, positionals[0] ?? "", apiOptions)

	if (values.output === "json") {
		console.log(JSON.stringify(serializeTemplate(template), null, 2))
		return 0
	}

	for (const line of renderTemplateCard(template, deps.color ?? false, deps.now?.() ?? new Date())) {
		console.log(line)
	}
	return 0
}

async function resolveWorkspaceTemplate(
	apiKey: string,
	ref: string,
	options: WorkspaceTemplateOptions,
	allowPrefix = true,
): Promise<WorkspaceTemplate> {
	// Templates are addressed by ID in the API; when the ref is a name,
	// list-and-match (the API has no by-name lookup).
	if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref)) {
		return getWorkspaceTemplate(apiKey, ref, options)
	}

	const all = await listWorkspaceTemplates(apiKey, options)
	const matches = all.filter((t) => t.name === ref || (allowPrefix && t.name.startsWith(ref)))
	if (matches.length === 0) throw new TemplateNotFoundError(ref)
	if (matches.length > 1) {
		throw new AmbiguousTemplateError(
			ref,
			matches.map((t) => t.name),
		)
	}
	const template = matches[0]
	if (!template) throw new TemplateNotFoundError(ref)
	return template
}

async function runTemplatesDelete(args: string[], deps: TemplatesDeps): Promise<number> {
	const { values, positionals } = parseFlags("templates delete", args, {
		force: { type: "boolean", short: "f" },
	})
	if (values.help) {
		console.log(`Usage:
  kimchictl templates delete <name-or-id> [options]

Deletes a template without affecting existing workspaces.

Options:
  --force, -f   Skip the confirmation prompt
  --help        Show this help`)
		return 0
	}
	if (positionals.length !== 1) {
		throw new UsageError("kimchictl templates delete: expected exactly one template name or ID")
	}

	const credential = await resolveCredential(deps.env)
	const apiOptions = apiOptionsForCredential(credential, { fetch: deps.fetch })
	const template = await resolveWorkspaceTemplate(credential.bearer, positionals[0] ?? "", apiOptions, false)

	if (!values.force) {
		const interactive = deps.interactive ?? isInteractive()
		const question = `Delete template "${template.name}"? This cannot be undone; existing workspaces are not affected. [y/N] `
		const ok = await (deps.confirm ? deps.confirm(question) : interactive ? confirm(question) : false)
		if (!ok) {
			if (!deps.confirm && !interactive) {
				console.error(`kimchictl templates delete: not interactive — re-run with --force to delete ${template.name}`)
				return 1
			}
			console.log("Aborted.")
			return 0
		}
	}

	await deleteWorkspaceTemplate(credential.bearer, template.id, apiOptions)
	console.log(`✓ deleted template ${template.name}`)
	return 0
}

const INLINE_EDIT_FLAGS = [
	"desc",
	"cpu",
	"memory",
	"storage",
	"dep",
	"files",
	"egress-allow",
	"egress-deny",
	"egress-default-allow",
	"egress-default-deny",
	"init-script",
	"clear-desc",
	"clear-cpu",
	"clear-memory",
	"clear-storage",
	"clear-deps",
	"clear-egress",
	"clear-init-script",
	"clear-files",
	"clear-archive-retention",
] as const

async function runTemplatesEdit(args: string[], deps: TemplatesDeps): Promise<number> {
	const { values, positionals } = parseFlags("templates edit", args, {
		file: { type: "string", short: "f" },
		desc: { type: "string" },
		cpu: { type: "string" },
		memory: { type: "string" },
		storage: { type: "string" },
		dep: { type: "string", multiple: true },
		files: { type: "string", multiple: true },
		"egress-allow": { type: "string", multiple: true },
		"egress-deny": { type: "string", multiple: true },
		"egress-default-allow": { type: "boolean" },
		"egress-default-deny": { type: "boolean" },
		"init-script": { type: "string" },
		"clear-desc": { type: "boolean" },
		"clear-cpu": { type: "boolean" },
		"clear-memory": { type: "boolean" },
		"clear-storage": { type: "boolean" },
		"clear-deps": { type: "boolean" },
		"clear-egress": { type: "boolean" },
		"clear-init-script": { type: "boolean" },
		"clear-files": { type: "boolean" },
		"clear-archive-retention": { type: "boolean" },
	})
	if (values.help) {
		console.log(EDIT_USAGE)
		return 0
	}
	if (positionals.length !== 1) {
		throw new UsageError("kimchictl templates edit: expected exactly one template name or ID")
	}

	const file = validateEditFlags(values)
	const fileInput = file ? readTemplateEditFile(file) : undefined
	const fileUpdates = file ? undefined : readFilesFlag(values.files)
	const credential = await resolveCredential(deps.env)
	const apiOptions = apiOptionsForCredential(credential, { fetch: deps.fetch })
	const template = await resolveWorkspaceTemplate(credential.bearer, positionals[0] ?? "", apiOptions, false)

	if (fileInput?.name !== undefined && fileInput.name !== template.name) {
		throw new UsageError(
			`kimchictl templates edit: template name is immutable: "${fileInput.name}" does not match stored name "${template.name}"`,
		)
	}

	const input = fileInput ?? buildInlineTemplateUpdate(template, values, fileUpdates)
	const updated = await updateWorkspaceTemplate(credential.bearer, template.id, input, apiOptions)
	console.log(`✓ updated template ${updated.name || template.name}`)
	return 0
}

function validateEditFlags(values: FlagValues): string | undefined {
	const file = values.file
	if (file !== undefined && (typeof file !== "string" || file.length === 0)) {
		throw new UsageError("kimchictl templates edit: --file requires a non-empty path")
	}

	const hasInline = INLINE_EDIT_FLAGS.some((flag) => values[flag] !== undefined)
	if (file !== undefined && hasInline) {
		throw new UsageError(
			"kimchictl templates edit: --file and inline edit/clear flags are mutually exclusive — the file replaces the full definition",
		)
	}
	if (file === undefined && !hasInline) {
		throw new UsageError("kimchictl templates edit: no changes specified — use inline edit/clear flags or --file")
	}

	for (const flag of ["egress-allow", "egress-deny"] as const) {
		const entries = values[flag]
		if (Array.isArray(entries) && entries.some((entry) => typeof entry !== "string" || entry.trim().length === 0)) {
			throw new UsageError(`kimchictl templates edit: --${flag} requires non-empty destinations`)
		}
	}

	for (const [setFlag, clearFlag] of [
		["desc", "clear-desc"],
		["cpu", "clear-cpu"],
		["memory", "clear-memory"],
		["storage", "clear-storage"],
		["dep", "clear-deps"],
		["init-script", "clear-init-script"],
		["files", "clear-files"],
	] as const) {
		if (values[setFlag] !== undefined && values[clearFlag] !== undefined) {
			throw new UsageError(`kimchictl templates edit: --${setFlag} and --${clearFlag} are mutually exclusive`)
		}
	}
	if (values["egress-default-allow"] && values["egress-default-deny"]) {
		throw new UsageError(
			"kimchictl templates edit: --egress-default-allow and --egress-default-deny are mutually exclusive",
		)
	}
	if (
		values["clear-egress"] &&
		["egress-allow", "egress-deny", "egress-default-allow", "egress-default-deny"].some(
			(flag) => values[flag] !== undefined,
		)
	) {
		throw new UsageError("kimchictl templates edit: --clear-egress cannot be combined with other egress flags")
	}
	return file
}

function readTemplateJSONFile(file: string, command: string): unknown {
	let contents: string
	try {
		contents = readFileSync(resolve(file), "utf-8")
	} catch {
		throw new UsageError(`${command}: --file: cannot read ${file}`)
	}

	try {
		return JSON.parse(contents) as unknown
	} catch {
		throw new UsageError(`${command}: --file: invalid JSON`)
	}
}

function readTemplateEditFile(file: string): UpdateTemplateInput {
	const raw = readTemplateJSONFile(file, "kimchictl templates edit")
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new UsageError("kimchictl templates edit: --file must contain a JSON object")
	}

	const value = raw as Record<string, unknown>
	if (value.name !== undefined && typeof value.name !== "string") {
		throw new UsageError('kimchictl templates edit: --file: "name" must be a string')
	}
	if (value.description !== undefined && typeof value.description !== "string") {
		throw new UsageError('kimchictl templates edit: --file: "description" must be a string')
	}
	if (
		value.spec !== undefined &&
		(typeof value.spec !== "object" || value.spec === null || Array.isArray(value.spec))
	) {
		throw new UsageError('kimchictl templates edit: --file: "spec" must be an object')
	}

	// Ignore output-only fields from `templates get --output json`. Omitted
	// editable fields stay omitted deliberately: the API treats this as a full replacement.
	return {
		...(typeof value.name === "string" ? { name: value.name } : {}),
		...(typeof value.description === "string" ? { description: value.description } : {}),
		...(typeof value.spec === "object" && value.spec !== null ? { spec: value.spec as WorkspaceTemplateSpec } : {}),
	}
}

function readFilesFlag(value: FlagValues[string]): Record<string, string> | undefined {
	if (value === undefined) return undefined

	const entries = Array.isArray(value) ? value : []
	const files: Array<[string, string]> = []
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
	for (const entry of entries) {
		const separator = typeof entry === "string" ? entry.indexOf("=") : -1
		const sandboxPath = separator >= 0 && typeof entry === "string" ? entry.slice(0, separator) : ""
		const sourcePath = separator >= 0 && typeof entry === "string" ? entry.slice(separator + 1) : ""
		if (sandboxPath.trim().length === 0 || sourcePath.trim().length === 0) {
			throw new UsageError("kimchictl templates edit: --files requires <sandbox-path>=<local-path>")
		}
		try {
			const bytes = readFileSync(resolve(sourcePath))
			files.push([sandboxPath, decoder.decode(bytes)])
		} catch {
			throw new UsageError(`kimchictl templates edit: --files: cannot read ${sourcePath}`)
		}
	}
	return Object.fromEntries(files)
}

function buildInlineTemplateUpdate(
	template: WorkspaceTemplate,
	values: FlagValues,
	fileUpdates: Record<string, string> | undefined,
): UpdateTemplateInput {
	const spec: WorkspaceTemplateSpec = structuredClone(template.spec ?? {})
	let description = template.description
	if (values["clear-desc"]) description = ""
	else if (typeof values.desc === "string") description = values.desc

	for (const [flag, field] of [
		["cpu", "cpu"],
		["memory", "memory"],
		["storage", "pvcSize"],
	] as const) {
		const value = values[flag]
		if (typeof value === "string") {
			const resources = spec.resources ?? {}
			resources[field] = value
			spec.resources = resources
		}
	}
	for (const [flag, field] of [
		["clear-cpu", "cpu"],
		["clear-memory", "memory"],
		["clear-storage", "pvcSize"],
	] as const) {
		if (values[flag] && spec.resources) spec.resources[field] = undefined
	}
	if (spec.resources && !spec.resources.cpu && !spec.resources.memory && !spec.resources.pvcSize) {
		spec.resources = undefined
	}

	if (values["clear-deps"]) spec.dependencies = undefined
	else if (values.dep !== undefined) spec.dependencies = stringArrayFlag(values.dep)

	if (values["clear-egress"]) {
		spec.egressPolicy = undefined
	} else {
		const hasEgressEdit = ["egress-allow", "egress-deny", "egress-default-allow", "egress-default-deny"].some(
			(flag) => values[flag] !== undefined,
		)
		if (hasEgressEdit) {
			const egressPolicy = spec.egressPolicy ?? {}
			if (values["egress-allow"] !== undefined) egressPolicy.allowed = stringArrayFlag(values["egress-allow"])
			if (values["egress-deny"] !== undefined) egressPolicy.denied = stringArrayFlag(values["egress-deny"])
			if (values["egress-default-allow"]) egressPolicy.denyByDefault = false
			if (values["egress-default-deny"]) egressPolicy.denyByDefault = true
			spec.egressPolicy = egressPolicy
		}
	}

	if (values["clear-init-script"]) spec.initScript = undefined
	else if (typeof values["init-script"] === "string") {
		spec.initScript = readInitScript(values["init-script"], "kimchictl templates edit")
	}
	if (values["clear-files"]) spec.files = undefined
	else if (fileUpdates) spec.files = { ...spec.files, ...fileUpdates }
	if (values["clear-archive-retention"]) spec.archiveRetention = undefined

	return {
		name: template.name,
		description,
		...(Object.values(spec).some((value) => value !== undefined) ? { spec } : {}),
	}
}

function stringArrayFlag(value: FlagValues[string]): string[] {
	return Array.isArray(value)
		? value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
		: []
}

function readInitScript(raw: string, command: string): string {
	if (!raw.startsWith("@")) return raw
	const scriptPath = raw.slice(1)
	try {
		return readFileSync(resolve(scriptPath), "utf-8")
	} catch {
		throw new UsageError(`${command}: --init-script: cannot read ${scriptPath}`)
	}
}

async function runTemplatesCreate(args: string[], deps: TemplatesDeps): Promise<number> {
	const { values, positionals } = parseFlags("templates create", args, {
		file: { type: "string", short: "f" },
		name: { type: "string" },
		desc: { type: "string" },
		cpu: { type: "string" },
		memory: { type: "string" },
		storage: { type: "string" },
		dep: { type: "string", multiple: true },
		"egress-allow": { type: "string", multiple: true },
		"egress-deny": { type: "string", multiple: true },
		"egress-default-allow": { type: "boolean" },
		"init-script": { type: "string" },
	})
	if (values.help) {
		console.log(CREATE_USAGE)
		return 0
	}
	if (positionals.length > 0) {
		throw new UsageError("kimchictl templates create: unexpected positional argument")
	}

	let input: CreateTemplateInput

	const file = typeof values.file === "string" && values.file.length > 0 ? values.file : undefined
	if (file) {
		// --file and inline spec flags are mutually exclusive
		const inlineFlags = [
			"cpu",
			"memory",
			"storage",
			"dep",
			"egress-allow",
			"egress-deny",
			"egress-default-allow",
			"init-script",
		]
		const usedInline = inlineFlags.some((f) => values[f] !== undefined)
		if (usedInline) {
			throw new UsageError(
				"kimchictl templates create: --file and inline spec flags are mutually exclusive — the file carries the full definition",
			)
		}
		if (typeof values.name === "string" && values.name.length > 0) {
			throw new UsageError(
				"kimchictl templates create: --file and --name are mutually exclusive (the file carries the name)",
			)
		}
		const raw = readTemplateJSONFile(file, "kimchictl templates create")
		if (
			typeof raw !== "object" ||
			raw === null ||
			!("name" in raw) ||
			typeof raw.name !== "string" ||
			raw.name.length === 0
		) {
			throw new UsageError(`kimchictl templates create: --file: missing required field "name"`)
		}
		input = raw as CreateTemplateInput
	} else {
		// Inline flags
		const name = typeof values.name === "string" && values.name.length > 0 ? values.name : undefined
		if (!name) {
			throw new UsageError("kimchictl templates create: --name is required (or use --file)")
		}

		const spec: WorkspaceTemplateSpec = {}

		const resources: { cpu?: string; memory?: string; pvcSize?: string } = {}
		if (typeof values.cpu === "string" && values.cpu.length > 0) resources.cpu = values.cpu
		if (typeof values.memory === "string" && values.memory.length > 0) resources.memory = values.memory
		if (typeof values.storage === "string" && values.storage.length > 0) resources.pvcSize = values.storage
		if (Object.keys(resources).length > 0) spec.resources = resources

		const dependencies = (Array.isArray(values.dep) ? values.dep : []).filter(
			(d): d is string => typeof d === "string" && d.length > 0,
		)
		if (dependencies.length > 0) spec.dependencies = dependencies

		const egressAllowed = (Array.isArray(values["egress-allow"]) ? values["egress-allow"] : []).filter(
			(d): d is string => typeof d === "string" && d.length > 0,
		)
		const egressDenied = (Array.isArray(values["egress-deny"]) ? values["egress-deny"] : []).filter(
			(d): d is string => typeof d === "string" && d.length > 0,
		)
		const egressDefaultAllow = values["egress-default-allow"] === true
		if (egressAllowed.length > 0 || egressDenied.length > 0 || egressDefaultAllow) {
			spec.egressPolicy = {
				...(egressDefaultAllow ? { denyByDefault: false } : {}),
				...(egressAllowed.length > 0 ? { allowed: egressAllowed } : {}),
				...(egressDenied.length > 0 ? { denied: egressDenied } : {}),
			}
		}

		const initScriptRaw = typeof values["init-script"] === "string" ? values["init-script"] : undefined
		if (initScriptRaw) spec.initScript = readInitScript(initScriptRaw, "kimchictl templates create")

		input = {
			name,
			description: typeof values.desc === "string" && values.desc.length > 0 ? values.desc : undefined,
			spec: Object.keys(spec).length > 0 ? spec : undefined,
		}
	}

	// Validate the name pattern client-side (must match the proto's validation)
	if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(input.name)) {
		throw new UsageError(
			`kimchictl templates create: name "${input.name}" is invalid — must be lowercase alphanumeric, dots, and dashes (e.g. "rust", "python-django")`,
		)
	}

	const credential = await resolveCredential(deps.env)
	const created = await createWorkspaceTemplate(
		credential.bearer,
		input,
		apiOptionsForCredential(credential, { fetch: deps.fetch }),
	)
	console.log(`✓ created template ${created.name}`)
	return 0
}

function renderTemplateCard(template: WorkspaceTemplate, color: boolean, now: Date): string[] {
	const dimText = (text: string) => (color ? `\x1b[2m${text}\x1b[0m` : text)
	const lines: string[] = [`${template.name || template.id.slice(0, 12)}  ${dimText("template")}`]
	if (template.description) lines.push(dimText(`  ${template.description}`))

	const parts: string[] = []
	const res = template.spec?.resources
	if (res) {
		if (res.cpu) parts.push(formatMillicores(parseQuantity(res.cpu)))
		if (res.memory) parts.push(formatBytes(parseByteQuantity(res.memory)))
	}
	if (parts.length > 0) {
		lines.push(dimText(`  ${parts.join(" · ")}`))
	}

	const dependencies = template.spec?.dependencies
	if (dependencies && dependencies.length > 0) {
		lines.push(`  deps  ${dependencies.join(", ")}`)
	}

	const eg = template.spec?.egressPolicy
	if (eg) {
		const egParts: string[] = []
		if (eg.denyByDefault === false) egParts.push("default-allow")
		if (eg.allowed && eg.allowed.length > 0) egParts.push(`allow: ${eg.allowed.join(", ")}`)
		if (eg.denied && eg.denied.length > 0) egParts.push(`deny: ${eg.denied.join(", ")}`)
		if (egParts.length > 0) lines.push(dimText(`  egress  ${egParts.join(" · ")}`))
	}

	lines.push(dimText(`  updated ${formatAge(template.updateTime, now)} ago`))
	return lines
}

function serializeTemplate(t: WorkspaceTemplate): Record<string, unknown> {
	return {
		id: t.id,
		name: t.name,
		...(t.description ? { description: t.description } : {}),
		spec: t.spec,
		...(t.createdBy ? { createdBy: t.createdBy } : {}),
		...(t.updateTime.getTime() > 0 ? { updateTime: t.updateTime.toISOString() } : {}),
	}
}

/** Parse a k8s CPU quantity string ("500m", "2") to millicores. */
function parseQuantity(q: string): number | undefined {
	const value = Number.parseFloat(q.replace(/m$/, ""))
	if (Number.isNaN(value)) return undefined
	return q.endsWith("m") ? value : value * 1000
}

/** Parse a k8s memory/storage quantity string ("1Gi", "512Mi") to bytes. */
function parseByteQuantity(q: string): number | undefined {
	const units: Record<string, number> = { Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4 }
	for (const [suffix, mult] of Object.entries(units)) {
		if (q.endsWith(suffix)) {
			const value = Number.parseFloat(q.slice(0, -suffix.length))
			if (!Number.isNaN(value)) return value * mult
		}
	}
	const value = Number.parseFloat(q)
	if (!Number.isNaN(value)) return value
	return undefined
}

/** Canonical harness-package entry: guard exit codes for the kimchi.commands manifest. */
export const run: (args: string[], deps?: TemplatesDeps) => Promise<number> = guardCommand(runTemplates)
