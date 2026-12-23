import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { verifyApiKey } from "../api/keys.js"
import { apiOptionsForCredential } from "../api/options.js"
import { resolveWorkspace } from "../api/resolver.js"
import { formatAge, formatBytes, formatMillicores } from "../api/resources.js"
import { listWorkspaceSnapshots, type WorkspaceBackup } from "../api/snapshots.js"
import { getWorkspaceTemplate } from "../api/templates.js"
import { resumeWorkspace, suspendWorkspace } from "../api/tokens.js"
import { type ApiOptions, RemoteAuthError, RemoteNetworkError } from "../api/types.js"
import { waitForWorkspaceActive } from "../api/wait.js"
import {
	type CreateWorkspaceSpec,
	createWorkspace,
	deleteWorkspace,
	listWorkspaces,
	type UpdateWorkspaceInput,
	updateWorkspace,
	type Workspace,
} from "../api/workspaces.js"
import { resolveWebAppUrl } from "../auth/browser-login.js"
import { resolveCredential } from "../auth/resolve.js"
import { resolveSshDomain } from "../ssh/config.js"
import { parseFlags, UsageError } from "./flags.js"
import { guardCommand } from "./guard.js"
import { confirm, isInteractive } from "./prompt.js"
import { formatTable } from "./table.js"

export interface WorkspaceDeps {
	fetch?: typeof globalThis.fetch
	env?: NodeJS.ProcessEnv
	/** Override TTY interactivity detection (tests). */
	interactive?: boolean
	/** Confirmation override (tests). */
	confirm?: (question: string) => Promise<boolean>
	/** Clock override for deterministic AGE columns (tests). */
	now?: () => Date
	/** Sleep override for the create/resume wait loop (tests). */
	sleep?: (ms: number) => Promise<void>
	/** stderr writer override for wait-progress ticks (tests); defaults to process.stderr. */
	stderr?: (chunk: string) => void
	/** ANSI colors on stdout (tests); defaults to stdout being a TTY. */
	color?: boolean
}

const GROUP_USAGE = `Usage:
  kimchictl workspace <verb> [options]

Verbs:
  create   Create a workspace (server generates the alias)
  list     List workspaces  (alias: ls)
  get      Show workspace details
  update   Update workspace configuration
  delete   Delete a workspace  (alias: rm)
  suspend  Suspend (hibernate) a workspace
  resume   Resume a suspended workspace (waits for ACTIVE)
  backups  List workspace volume backups
  restore  Restore a backup into a new workspace (waits for ACTIVE)

Create options:
  --desc <text>              Description
  --template <name>          Workspace template (conflicts with spec flags)
  --template-id <uuid>       Template ID (alternative to --template)
  --cpu <qty>                CPU request (e.g. "500m", "2")
  --memory <qty>             Memory request (e.g. "1Gi", "512Mi")
  --storage <qty>            PVC size (e.g. "20Gi")
  --dep <tool>               CLI tool to install (repeatable, e.g. --dep jq --dep node@22)
  --egress-allow <dest>      Allow egress destination (repeatable)
  --egress-deny <dest>       Deny egress destination (repeatable)
  --egress-default-allow     Allow egress by default (default)
  --egress-default-deny      Deny egress by default
  --init-script <script>     Boot script (or @file to read from file)
  --no-wait                  Skip waiting for ACTIVE
  --timeout <seconds>        Wait timeout (default 60)

Update options:
  --cpu <qty>                CPU request (e.g. "500m", "2")
  --memory <qty>             Memory request (e.g. "1Gi", "512Mi")
  --storage <qty>            PVC size (cannot be shrunk)
  --idle-timeout <seconds>   Auto-hibernation timeout; 0 disables it
  --egress-allow <dest>      Replace allowed destinations (repeatable)
  --egress-deny <dest>       Replace denied destinations (repeatable)
  --egress-default-allow     Allow egress by default
  --egress-default-deny      Deny egress by default
  --secret <ENV=UUID>        Secret reference for replacement map (repeatable)
  --clear-secrets            Clear all secret references
  --reboot                   Apply changes and restart an ACTIVE workspace

Options:
  --help   Show this help`

/** `kimchictl workspace <verb> …` — group command; also mounted as hidden alias `ws`. */
export async function runWorkspace(args: string[], deps: WorkspaceDeps = {}): Promise<number> {
	const [verb, ...rest] = args
	switch (verb) {
		case "create":
			return runCreate(rest, deps)
		case "list":
		case "ls":
			return runList(rest, deps)
		case "get":
			return runGet(rest, deps)
		case "update":
			return runWorkspaceUpdate(rest, deps)
		case "delete":
		case "rm":
			return runDelete(rest, deps)
		case "suspend":
			return runSuspend(rest, deps)
		case "resume":
			return runResume(rest, deps)
		case "backups":
			return runBackups(rest, deps)
		case "restore":
			return runRestore(rest, deps)
		case "help":
		case "--help":
		case "-h":
		case undefined:
			console.log(GROUP_USAGE)
			return verb === undefined ? 2 : 0
		default:
			console.error(`kimchictl workspace: unknown verb "${verb}"`)
			console.error(GROUP_USAGE)
			return 2
	}
}

// ---------------------------------------------------------------- create

const CREATE_USAGE = `Usage:
  kimchictl workspace create [options]

Options:
  --desc <text>              Description
  --template <name>          Workspace template (conflicts with spec flags)
  --template-id <uuid>       Template ID (alternative to --template)
  --cpu <qty>                CPU request (e.g. "500m", "2")
  --memory <qty>             Memory request (e.g. "1Gi", "512Mi")
  --storage <qty>            PVC size (e.g. "20Gi")
  --dep <tool>               CLI tool to install (repeatable, e.g. --dep jq --dep node@22)
  --egress-allow <dest>      Allow egress destination (repeatable)
  --egress-deny <dest>       Deny egress destination (repeatable)
  --egress-default-allow     Allow egress by default (default)
  --egress-default-deny      Deny egress by default
  --init-script <script>     Boot script (or @file to read from file)
  --no-wait                  Skip waiting for ACTIVE
  --timeout <seconds>        Wait timeout (default 60)
  --help                     Show this help`

async function runCreate(args: string[], deps: WorkspaceDeps): Promise<number> {
	const { values, positionals } = parseFlags("workspace create", args, {
		desc: { type: "string" },
		template: { type: "string", short: "t" },
		"template-id": { type: "string" },
		cpu: { type: "string" },
		memory: { type: "string" },
		storage: { type: "string" },
		dep: { type: "string", multiple: true },
		"egress-allow": { type: "string", multiple: true },
		"egress-deny": { type: "string", multiple: true },
		"egress-default-allow": { type: "boolean" },
		"egress-default-deny": { type: "boolean" },
		"init-script": { type: "string" },
		"no-wait": { type: "boolean" },
		timeout: { type: "string", default: "60" },
	})
	if (values.help) {
		console.log(CREATE_USAGE)
		return 0
	}
	if (positionals.length > 0) {
		throw new UsageError(
			"kimchictl workspace create: unexpected positional argument (workspaces are named by the server)",
		)
	}
	if (values["egress-default-allow"] && values["egress-default-deny"]) {
		throw new UsageError(
			"kimchictl workspace create: --egress-default-allow and --egress-default-deny are mutually exclusive",
		)
	}

	const timeoutSeconds = parseTimeoutSeconds(values.timeout, "workspace create")
	const desc = typeof values.desc === "string" && values.desc.length > 0 ? values.desc : undefined

	const templateName = typeof values.template === "string" && values.template.length > 0 ? values.template : undefined
	const templateId =
		typeof values["template-id"] === "string" && values["template-id"].length > 0 ? values["template-id"] : undefined

	// Collect explicit spec parameters from the flags.
	const resources: { cpu?: string; memory?: string; pvcSize?: string } = {}
	if (typeof values.cpu === "string" && values.cpu.length > 0) resources.cpu = values.cpu
	if (typeof values.memory === "string" && values.memory.length > 0) resources.memory = values.memory
	if (typeof values.storage === "string" && values.storage.length > 0) resources.pvcSize = values.storage

	const dependencies = (Array.isArray(values.dep) ? values.dep : []).filter(
		(d): d is string => typeof d === "string" && d.length > 0,
	)
	const egressAllowed = (Array.isArray(values["egress-allow"]) ? values["egress-allow"] : []).filter(
		(d): d is string => typeof d === "string" && d.length > 0,
	)
	const egressDenied = (Array.isArray(values["egress-deny"]) ? values["egress-deny"] : []).filter(
		(d): d is string => typeof d === "string" && d.length > 0,
	)
	const egressDefaultAllow = values["egress-default-allow"] === true
	const egressDefaultDeny = values["egress-default-deny"] === true
	const denyByDefault = egressDefaultDeny
	const hasEgressDefaultFlags = egressDefaultAllow || egressDefaultDeny
	const initScriptRaw = typeof values["init-script"] === "string" ? values["init-script"] : undefined

	// @file syntax for --init-script: read the script from a file.
	let initScript: string | undefined
	if (initScriptRaw) {
		if (initScriptRaw.startsWith("@")) {
			const filePath = initScriptRaw.slice(1)
			try {
				initScript = readFileSync(resolve(filePath), "utf-8")
			} catch {
				throw new UsageError(`kimchictl workspace create: --init-script: cannot read ${filePath}`)
			}
		} else {
			initScript = initScriptRaw
		}
	}

	const hasSpec =
		Object.keys(resources).length > 0 ||
		dependencies.length > 0 ||
		egressAllowed.length > 0 ||
		egressDenied.length > 0 ||
		hasEgressDefaultFlags ||
		initScript !== undefined

	// Mutual exclusion: template fields and spec parameters cannot coexist
	// (the API rejects both — proto: "conflicts with spec").
	if ((templateName || templateId) && hasSpec) {
		throw new UsageError(
			"kimchictl workspace create: --template and spec flags (--cpu, --memory, --storage, --dep, --egress-*, --init-script) are mutually exclusive — a template provides these values",
		)
	}
	if (templateName && templateId) {
		throw new UsageError("kimchictl workspace create: --template and --template-id are mutually exclusive")
	}

	const spec: CreateWorkspaceSpec | undefined =
		templateName || templateId
			? undefined
			: {
					...(Object.keys(resources).length > 0 ? { resources } : {}),
					...(dependencies.length > 0 ? { dependencies } : {}),
					egressPolicy: {
						denyByDefault,
						...(egressAllowed.length > 0 ? { allowed: egressAllowed } : {}),
						...(egressDenied.length > 0 ? { denied: egressDenied } : {}),
					},
					...(initScript !== undefined ? { initScript } : {}),
				}

	const credential = await resolveCredential(deps.env)
	const key = credential.bearer
	const apiOptions = apiOptionsForCredential(credential, { fetch: deps.fetch })

	const created = await createWorkspace(key, {
		...apiOptions,
		description: desc,
		templateName,
		templateId,
		spec,
	})
	// Success-path info goes to stdout (terminals that color stderr red made
	// this look like an error); only warnings and the transient progress
	// spinner stay on stderr.
	console.log(`✓ created ${created.alias} (${created.status})`)

	let current = created
	if (!values["no-wait"]) {
		// kap's create poll: 2s cadence, deadline, progress on stderr.
		current = await waitForActiveWithTicks(key, created.id, deps, timeoutSeconds * 1000, apiOptions)
		if (current.status !== "active") {
			console.error(`  ⚠ workspace still initializing — check with: kimchictl workspace get ${created.alias}`)
		}
	}

	if (current.uri) {
		console.log()
		for (const line of connectLines(current, deps.env)) console.log(line)
		console.log()
	}
	// The alias is the last stdout line: ALIAS=$(kimchictl workspace create | tail -1)
	console.log(current.alias)
	return 0
}

function parseTimeoutSeconds(raw: unknown, command: string): number {
	const seconds = typeof raw === "string" ? Number(raw) : Number.NaN
	if (!Number.isInteger(seconds) || seconds <= 0) {
		throw new UsageError(`kimchictl ${command}: --timeout must be a positive number of seconds`)
	}
	return seconds
}

// ---------------------------------------------------------------- list

async function runList(args: string[], deps: WorkspaceDeps): Promise<number> {
	const { values, positionals } = parseFlags("workspace list", args, {
		output: { type: "string", short: "o", default: "table" },
		all: { type: "boolean" },
	})
	if (values.help) {
		console.log(`Usage:
  kimchictl workspace list [options]

Lists your workspaces by default.

Options:
  --all               List all workspaces in the organization, including teammates'
  --output <format>   Output format: table | json (default: table)
  --help              Show this help`)
		return 0
	}
	if (positionals.length > 0) {
		throw new UsageError("kimchictl workspace list: unexpected positional argument")
	}
	if (values.output !== "json" && values.output !== "table") {
		// Validate before touching the network — usage errors fail fast and offline.
		throw new UsageError(
			`kimchictl workspace list: unsupported --output "${String(values.output)}" (expected table|json)`,
		)
	}

	const credential = await resolveCredential(deps.env)
	const apiOptions = apiOptionsForCredential(credential, { fetch: deps.fetch })
	let organizationId = credential.organizationId
	let creatorId: string | undefined
	// Own-workspaces-only is the default (kap `ws ls` parity): the creatorId
	// filter is the only line of defense against listing teammates' workspaces,
	// so when the control plane withholds the user id we fail rather than
	// silently degrade to an unfiltered list.
	if (!values.all) {
		const verified = await verifyApiKey(credential.bearer, apiOptions)
		// Only SSO carries an explicit org choice; an empty persisted choice is absent.
		organizationId =
			credential.source === "auth-json-oauth"
				? credential.organizationId || verified.organizationId
				: verified.organizationId
		if (!verified.userId) {
			throw new RemoteNetworkError(
				`Missing userId in verify response — cannot list only your workspaces; re-run with --all for the full organization list`,
			)
		}
		creatorId = verified.userId
	}
	const workspaces = await listWorkspaces(credential.bearer, {
		...apiOptions,
		organizationId,
		creatorId,
	})

	if (values.output === "json") {
		console.log(JSON.stringify(workspaces.map(serializeWorkspace), null, 2))
		return 0
	}

	const now = deps.now?.() ?? new Date()
	const rows = workspaces.map((w) => [
		w.description.trim() ? w.description : w.alias,
		w.id,
		w.status,
		w.cluster,
		w.templateName || "-",
		formatAge(w.createdAt, now),
		formatMillicores(w.cpuMillicores),
		formatBytes(w.ramBytes),
		formatBytes(w.pvcSizeBytes),
		w.uri ?? "",
	])
	console.log(formatTable(["NAME", "ID", "STATUS", "CLUSTER", "TEMPLATE", "AGE", "CPU", "RAM", "PVC", "URI"], rows))
	return 0
}

// ---------------------------------------------------------------- get

async function runGet(args: string[], deps: WorkspaceDeps): Promise<number> {
	const { values, positionals } = parseFlags("workspace get", args, {
		output: { type: "string", short: "o", default: "text" },
	})
	if (values.help) {
		console.log(`Usage:
  kimchictl workspace get <name> [options]

Options:
  --output <format>   Output format: text | json (default: text)
  --help              Show this help`)
		return 0
	}
	if (positionals.length !== 1) {
		throw new UsageError("kimchictl workspace get: expected exactly one workspace name")
	}
	if (values.output !== "json" && values.output !== "text") {
		throw new UsageError(
			`kimchictl workspace get: unsupported --output "${String(values.output)}" (expected text|json)`,
		)
	}

	const credential = await resolveCredential(deps.env)
	// Accepts a UUID, full alias, or alias prefix (see api/resolver.ts).
	const workspace = await resolveWorkspace(
		credential.bearer,
		positionals[0] ?? "",
		apiOptionsForCredential(credential, { fetch: deps.fetch }),
	)

	if (values.output === "json") {
		console.log(JSON.stringify(serializeWorkspace(workspace), null, 2))
		return 0
	}

	const now = deps.now?.() ?? new Date()
	const color = deps.color ?? process.stdout.isTTY === true
	for (const line of renderWorkspaceCard(workspace, deps.env, color, now)) console.log(line)
	return 0
}

// ---------------------------------------------------------------- update

const UPDATE_USAGE = `Usage:
  kimchictl workspace update <name> [options]

Updates a SUSPENDED workspace in place. Updating an ACTIVE workspace requires
--reboot, which applies the changes and immediately requests a restart.

Options:
  --cpu <qty>                CPU request (e.g. "500m", "2")
  --memory <qty>             Memory request (e.g. "1Gi", "512Mi")
  --storage <qty>            PVC size (cannot be shrunk)
  --idle-timeout <seconds>   Auto-hibernation timeout: 0 or 3600-3153600000
  --egress-allow <dest>      Replace allowed destinations (repeatable)
  --egress-deny <dest>       Replace denied destinations (repeatable)
  --egress-default-allow     Allow egress by default
  --egress-default-deny      Deny egress by default
  --secret <ENV=UUID>        Secret reference for replacement map (repeatable)
  --clear-secrets            Clear all secret references
  --reboot                   Apply changes and restart an ACTIVE workspace
  --help                     Show this help

Any egress flag replaces the entire egress policy; omitted lists are cleared.
Egress is deny-by-default unless --egress-default-allow is explicitly set.
Secret flags replace the entire environment-variable-to-secret-ID mapping.`

async function runWorkspaceUpdate(args: string[], deps: WorkspaceDeps): Promise<number> {
	const { values, positionals } = parseFlags("workspace update", args, {
		cpu: { type: "string" },
		memory: { type: "string" },
		storage: { type: "string" },
		"idle-timeout": { type: "string" },
		"egress-allow": { type: "string", multiple: true },
		"egress-deny": { type: "string", multiple: true },
		"egress-default-allow": { type: "boolean" },
		"egress-default-deny": { type: "boolean" },
		secret: { type: "string", multiple: true },
		"clear-secrets": { type: "boolean" },
		reboot: { type: "boolean" },
	})
	if (values.help) {
		console.log(UPDATE_USAGE)
		return 0
	}
	if (positionals.length !== 1) {
		throw new UsageError("kimchictl workspace update: expected exactly one workspace name")
	}
	if (values["egress-default-allow"] && values["egress-default-deny"]) {
		throw new UsageError(
			"kimchictl workspace update: --egress-default-allow and --egress-default-deny are mutually exclusive",
		)
	}
	if (values["clear-secrets"] && values.secret !== undefined) {
		throw new UsageError("kimchictl workspace update: --secret and --clear-secrets are mutually exclusive")
	}

	const input: UpdateWorkspaceInput = {}
	for (const [flag, field] of [
		["cpu", "cpu"],
		["memory", "memory"],
		["storage", "pvcSize"],
	] as const) {
		if (values[flag] !== undefined) input[field] = requiredUpdateString(values[flag], flag)
	}

	const idleTimeout = parseIdleTimeout(values["idle-timeout"])
	if (idleTimeout !== undefined) input.idleTimeout = idleTimeout

	const hasEgressUpdate = ["egress-allow", "egress-deny", "egress-default-allow", "egress-default-deny"].some(
		(flag) => values[flag] !== undefined,
	)
	if (hasEgressUpdate) {
		input.egressPolicy = {
			// Keep the API's fail-closed default explicit on the wire. Default-allow
			// is a deliberate choice, never a side effect of another egress edit.
			denyByDefault: values["egress-default-allow"] !== true,
			...(values["egress-allow"] !== undefined
				? { allowed: updateStringArray(values["egress-allow"], "egress-allow") }
				: {}),
			...(values["egress-deny"] !== undefined
				? { denied: updateStringArray(values["egress-deny"], "egress-deny") }
				: {}),
		}
	}

	if (values["clear-secrets"]) {
		input.secretReferences = { noSecrets: {} }
	} else if (values.secret !== undefined) {
		input.secretReferences = { secrets: { mappings: parseSecretMappings(values.secret) } }
	}
	if (values.reboot === true) input.reboot = true

	if (Object.keys(input).length === 0) {
		throw new UsageError("kimchictl workspace update: no changes specified — use update flags or --reboot")
	}

	const credential = await resolveCredential(deps.env)
	const apiOptions = apiOptionsForCredential(credential, { fetch: deps.fetch })
	// Accepts a UUID, full alias, or alias prefix (see api/resolver.ts).
	const workspace = await resolveWorkspace(credential.bearer, positionals[0] ?? "", apiOptions)
	const updated = await updateWorkspace(credential.bearer, workspace.id, input, apiOptions)
	console.log(`✓ updated ${updated.alias}`)
	return 0
}

function requiredUpdateString(value: unknown, flag: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new UsageError(`kimchictl workspace update: --${flag} requires a non-empty value`)
	}
	return value.trim()
}

function updateStringArray(value: unknown, flag: string): string[] {
	const entries = Array.isArray(value) ? value : []
	if (entries.some((entry) => typeof entry !== "string" || entry.trim().length === 0)) {
		throw new UsageError(`kimchictl workspace update: --${flag} requires non-empty destinations`)
	}
	return entries.filter((entry): entry is string => typeof entry === "string")
}

function parseSecretMappings(value: unknown): Record<string, string> {
	const entries = Array.isArray(value) ? value : []
	const mappings: Array<[string, string]> = []
	const environments = new Set<string>()
	for (const entry of entries) {
		const separator = typeof entry === "string" ? entry.indexOf("=") : -1
		const environment = separator >= 0 && typeof entry === "string" ? entry.slice(0, separator) : ""
		const secretId = separator >= 0 && typeof entry === "string" ? entry.slice(separator + 1) : ""
		if (!/^[A-Z_][A-Z0-9_]*$/.test(environment) || secretId.trim().length === 0) {
			throw new UsageError(
				"kimchictl workspace update: --secret requires <ENV_VAR>=<secret-id> with an uppercase environment variable",
			)
		}
		if (environments.has(environment)) {
			throw new UsageError(`kimchictl workspace update: duplicate --secret mapping for ${environment}`)
		}
		environments.add(environment)
		mappings.push([environment, secretId])
	}
	return Object.fromEntries(mappings)
}

function parseIdleTimeout(value: unknown): string | undefined {
	if (value === undefined) return undefined
	const raw = typeof value === "string" ? value : ""
	if (!/^\d+$/.test(raw)) {
		throw new UsageError("kimchictl workspace update: --idle-timeout must be a whole number of seconds")
	}
	const seconds = Number(raw)
	if (!Number.isSafeInteger(seconds) || (seconds !== 0 && (seconds < 3600 || seconds > 3_153_600_000))) {
		throw new UsageError("kimchictl workspace update: --idle-timeout must be 0 or between 3600 and 3153600000 seconds")
	}
	return `${seconds}s`
}

// ---------------------------------------------------------------- delete

async function runDelete(args: string[], deps: WorkspaceDeps): Promise<number> {
	const { values, positionals } = parseFlags("workspace delete", args, {
		force: { type: "boolean", short: "f" },
	})
	if (values.help) {
		console.log(`Usage:
  kimchictl workspace delete <name> [options]

Options:
  --force, -f    Skip the confirmation prompt
  --help          Show this help`)
		return 0
	}
	if (positionals.length !== 1) {
		throw new UsageError("kimchictl workspace delete: expected exactly one workspace name")
	}
	const ref = positionals[0] ?? ""

	const credential = await resolveCredential(deps.env)
	const apiOptions = apiOptionsForCredential(credential, { fetch: deps.fetch })
	// Resolve before prompting so the confirmation names the real target and
	// typos fail fast instead of after the user answered the prompt.
	const workspace = await resolveWorkspace(credential.bearer, ref, apiOptions)

	if (!values.force) {
		const interactive = deps.interactive ?? isInteractive()
		const question = `Delete workspace "${workspace.alias}"? [y/N] `
		const ok = await (deps.confirm ? deps.confirm(question) : interactive ? confirm(question) : false)
		if (!ok) {
			if (!deps.confirm && !interactive) {
				console.error(`kimchictl workspace delete: not interactive — re-run with --force to delete ${workspace.alias}`)
				return 1
			}
			console.log("Aborted.")
			return 0
		}
	}

	await deleteWorkspace(credential.bearer, workspace.id, apiOptions)
	console.log(`✓ deleted ${workspace.alias}`)
	return 0
}

// ---------------------------------------------------------------- suspend

async function runSuspend(args: string[], deps: WorkspaceDeps): Promise<number> {
	const { values, positionals } = parseFlags("workspace suspend", args, {})
	if (values.help) {
		console.log(`Usage:
  kimchictl workspace suspend <name>

Suspends (hibernates) a running workspace. Reversible — see workspace resume.

Options:
  --help   Show this help`)
		return 0
	}
	if (positionals.length !== 1) {
		throw new UsageError("kimchictl workspace suspend: expected exactly one workspace name")
	}

	const credential = await resolveCredential(deps.env)
	const apiOptions = apiOptionsForCredential(credential, { fetch: deps.fetch })
	const workspace = await resolveWorkspace(credential.bearer, positionals[0] ?? "", apiOptions)
	await suspendWorkspace(credential.bearer, workspace.id, {
		...apiOptions,
		orgId: await resolveOrgId(credential.bearer, apiOptions),
	})
	console.log(`✓ suspending ${workspace.alias}`)
	return 0
}

// ---------------------------------------------------------------- resume

async function runResume(args: string[], deps: WorkspaceDeps): Promise<number> {
	const { values, positionals } = parseFlags("workspace resume", args, {
		"no-wait": { type: "boolean" },
		timeout: { type: "string", default: "60" },
	})
	if (values.help) {
		console.log(`Usage:
  kimchictl workspace resume <name> [options]

Options:
  --no-wait           Skip waiting for ACTIVE
  --timeout <seconds> Wait timeout (default 60)
  --help              Show this help`)
		return 0
	}
	if (positionals.length !== 1) {
		throw new UsageError("kimchictl workspace resume: expected exactly one workspace name")
	}
	const timeoutSeconds = parseTimeoutSeconds(values.timeout, "workspace resume")

	const credential = await resolveCredential(deps.env)
	const apiOptions = apiOptionsForCredential(credential, { fetch: deps.fetch })
	const workspace = await resolveWorkspace(credential.bearer, positionals[0] ?? "", apiOptions)
	await resumeWorkspace(credential.bearer, workspace.id, {
		...apiOptions,
		orgId: await resolveOrgId(credential.bearer, apiOptions),
	})
	console.log(`✓ resuming ${workspace.alias}`)

	if (!values["no-wait"]) {
		const current = await waitForActiveWithTicks(
			credential.bearer,
			workspace.id,
			deps,
			timeoutSeconds * 1000,
			apiOptions,
		)
		if (current.status === "active") {
			console.log(`✓ ${workspace.alias} is active`)
		} else {
			// create still exits 0 here (the workspace exists and its connect
			// info prints anyway); resume's only product is an ACTIVE workspace,
			// so a missed deadline fails the command — `resume && ssh` chains
			// must not race a workspace that isn't ready.
			console.error(`  ⚠ workspace is still ${current.status} — check with: kimchictl workspace get ${workspace.alias}`)
			return 1
		}
	}
	return 0
}

// ---------------------------------------------------------------- backups

const BACKUPS_USAGE = `Usage:
  kimchictl workspace backups <name> [options]

Lists volume backups for a workspace. Only the workspace creator may list
backups; environments without the backup operator report no backups.
Statuses are creating, ready, failed, or unspecified (unknown; not restorable).

Options:
  --output <format>   Output format: table | json (default: table)
  --help              Show this help`

async function runBackups(args: string[], deps: WorkspaceDeps): Promise<number> {
	const { values, positionals } = parseFlags("workspace backups", args, {
		output: { type: "string", short: "o", default: "table" },
	})
	if (values.help) {
		console.log(BACKUPS_USAGE)
		return 0
	}
	if (positionals.length !== 1) {
		throw new UsageError("kimchictl workspace backups: expected exactly one workspace name")
	}
	if (values.output !== "json" && values.output !== "table") {
		throw new UsageError(
			`kimchictl workspace backups: unsupported --output "${String(values.output)}" (expected table|json)`,
		)
	}

	const credential = await resolveCredential(deps.env)
	const apiOptions = apiOptionsForCredential(credential, { fetch: deps.fetch })
	const workspace = await resolveWorkspace(credential.bearer, positionals[0] ?? "", apiOptions)
	const backups = await listWorkspaceSnapshots(credential.bearer, workspace.id, apiOptions)

	if (values.output === "json") {
		console.log(JSON.stringify(backups.map(serializeBackup), null, 2))
		return 0
	}

	const rows = backups.map((backup) => [
		backup.id,
		backup.status,
		formatBackupTimestamp(backup.createdAt),
		formatBackupTimestamp(backup.snapshotAt),
		backup.failureReason || "-",
	])
	console.log(formatTable(["ID", "STATUS", "CREATED", "SNAPSHOT TIME", "FAILURE"], rows))
	return 0
}

function formatBackupTimestamp(value: Date | undefined): string {
	return value?.toISOString() ?? "-"
}

function serializeBackup(backup: WorkspaceBackup): Record<string, unknown> {
	return {
		id: backup.id,
		workspaceId: backup.workspaceId,
		status: backup.status,
		createdAt: backup.createdAt?.toISOString(),
		snapshotAt: backup.snapshotAt?.toISOString(),
		failureReason: backup.failureReason,
	}
}

// ---------------------------------------------------------------- restore

const RESTORE_USAGE = `Usage:
  kimchictl workspace restore <name> --backup <id> [options]

Creates a NEW workspace from a READY volume backup. The source workspace stays
unchanged; the restored workspace gets its own alias and connection link.
If ACTIVE is not reached before the timeout, restore warns and exits 0,
like workspace create.

Options:
  --backup <id>       READY backup to restore (required)
  --desc <text>       Description (default: "<source name> (restored)")
  --no-wait           Skip waiting for ACTIVE
  --timeout <seconds> Wait timeout (default 60)
  --help              Show this help`

async function runRestore(args: string[], deps: WorkspaceDeps): Promise<number> {
	const { values, positionals } = parseFlags("workspace restore", args, {
		backup: { type: "string" },
		desc: { type: "string" },
		"no-wait": { type: "boolean" },
		timeout: { type: "string", default: "60" },
	})
	if (values.help) {
		console.log(RESTORE_USAGE)
		return 0
	}
	if (positionals.length !== 1) {
		throw new UsageError("kimchictl workspace restore: expected exactly one workspace name")
	}
	const backupId = requiredRestoreString(values.backup, "backup")
	const description = values.desc === undefined ? undefined : requiredRestoreString(values.desc, "desc")
	const timeoutSeconds = parseTimeoutSeconds(values.timeout, "workspace restore")

	const credential = await resolveCredential(deps.env)
	const key = credential.bearer
	const apiOptions = apiOptionsForCredential(credential, { fetch: deps.fetch })
	const source = await resolveWorkspace(key, positionals[0] ?? "", apiOptions)
	const backups = await listWorkspaceSnapshots(key, source.id, apiOptions)
	const matches = backups.filter((backup) => backup.id === backupId)
	if (matches.length === 0) {
		throw new RemoteNetworkError(`Backup "${backupId}" was not found for workspace "${source.alias}"`)
	}
	if (matches.length > 1) {
		throw new RemoteNetworkError(`Backup "${backupId}" is ambiguous for workspace "${source.alias}"`)
	}
	const selected = matches[0]
	if (!selected) throw new RemoteNetworkError(`Backup "${backupId}" could not be resolved`)
	if (selected.status !== "ready") {
		throw new RemoteNetworkError(`Backup "${backupId}" is ${selected.status}; only ready backups can be restored`)
	}

	let useTemplate = Boolean(source.templateId)
	if (source.templateId) {
		try {
			await getWorkspaceTemplate(key, source.templateId, apiOptions)
		} catch (err) {
			if (err instanceof RemoteAuthError && err.statusCode === 404) {
				useTemplate = false
			} else {
				const reason = err instanceof Error ? err.message : String(err)
				console.error(`  ⚠ could not verify template ${source.templateId}; keeping it for restore: ${reason}`)
			}
		}
	}

	const secretMappings = restoreSecretMappings(source)
	const spec: CreateWorkspaceSpec = {
		snapshotId: selected.id,
		...(secretMappings !== undefined ? { secretMappings } : {}),
		...(!useTemplate && source.resources ? { resources: source.resources } : {}),
	}
	const sourceName = source.description.trim() || source.alias
	const created = await createWorkspace(key, {
		...apiOptions,
		description: description ?? `${sourceName} (restored)`,
		templateId: useTemplate ? source.templateId : undefined,
		clientType: source.clientType || undefined,
		idleTimeout: source.idleTimeout,
		spec,
	})
	console.log(`✓ restored ${source.alias} from ${selected.id} as ${created.alias} (${created.status})`)

	let current = created
	if (!values["no-wait"]) {
		current = await waitForActiveWithTicks(key, created.id, deps, timeoutSeconds * 1000, apiOptions)
		if (current.status !== "active") {
			console.error(`  ⚠ workspace still ${current.status} — check with: kimchictl workspace get ${created.alias}`)
		}
	}

	if (current.uri) {
		console.log()
		for (const line of connectLines(current, deps.env)) console.log(line)
		console.log()
	}
	console.log(current.alias)
	return 0
}

function requiredRestoreString(value: unknown, flag: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new UsageError(`kimchictl workspace restore: --${flag} requires a non-empty value`)
	}
	return value.trim()
}

function restoreSecretMappings(workspace: Workspace): Record<string, string> | undefined {
	const refs = workspace.secretReferences
	if (!refs) return undefined
	if ("noSecrets" in refs) return {}
	return { ...refs.secrets.mappings }
}

// ---------------------------------------------------------------- shared

/** Lifecycle and restore URLs embed the org id — resolve it when the credential didn't carry one. */
async function resolveOrgId(key: string, options: ApiOptions): Promise<string> {
	return options.organizationId ?? (await verifyApiKey(key, options)).organizationId
}

/**
 * Wait for ACTIVE with progress ticks through the injectable stderr writer —
 * the same poll as resume-via-ssh (2s cadence, deadline). The trailing
 * newline only prints when a tick did, so a wait that ends before its first
 * tick leaves stderr clean (no stray blank line).
 */
async function waitForActiveWithTicks(
	key: string,
	workspaceId: string,
	deps: WorkspaceDeps,
	timeoutMs: number,
	apiOptions: ApiOptions,
): Promise<Workspace> {
	const write = deps.stderr ?? ((chunk: string) => process.stderr.write(chunk))
	const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
	let ticked = false
	const current = await waitForWorkspaceActive(key, workspaceId, {
		...apiOptions,
		timeoutMs,
		sleep,
		onTick: (elapsedSeconds) => {
			ticked = true
			write(`\r  waiting… ${elapsedSeconds}s`)
		},
	})
	if (ticked) write("\n")
	return current
}

/** Tinted status dot: green=active, yellow=transitional/suspended, dim=terminated. */
function statusDot(status: Workspace["status"], color: boolean): string {
	if (!color) return `● ${status}`
	const tint = status === "active" ? "\x1b[32m" : status === "terminated" ? "\x1b[2m" : "\x1b[33m"
	return `${tint}● ${status}\x1b[0m`
}

function dim(text: string, color: boolean): string {
	return color ? `\x1b[2m${text}\x1b[0m` : text
}

/** Connect hints shared by `get` and `create`: ssh command + Kimchi app IDE deep link. */
function connectLines(workspace: Workspace, env?: NodeJS.ProcessEnv): string[] {
	if (!workspace.uri) return []
	const domain = resolveSshDomain(undefined, env ?? process.env)
	const webAppUrl = resolveWebAppUrl({ webAppUrl: (env ?? process.env).KIMCHI_WEB_APP_URL }).replace(/\/+$/, "")
	const ideUrl = `${webAppUrl}/remote-sessions/${encodeURIComponent(workspace.id)}/ide`
	return ["  Connect:", `    $ ssh ${workspace.alias}.${domain}`, `    $ ${ideUrl}`]
}

/** Hero-line card ("Option C"): name+status first, dim metadata, resources, connect block. */
function renderWorkspaceCard(
	workspace: Workspace,
	env: NodeJS.ProcessEnv | undefined,
	color: boolean,
	now: Date,
): string[] {
	const lines: string[] = [`${workspace.alias}  ${statusDot(workspace.status, color)}`]
	if (workspace.description) lines.push(dim(`  ${workspace.description}`, color))

	const meta = [
		workspace.cluster ? `cluster ${workspace.cluster}` : "",
		workspace.clientType,
		workspace.templateName ? `from ${workspace.templateName}` : "",
		`created ${formatAge(workspace.createdAt, now)} ago`,
	].filter(Boolean)
	if (meta.length > 0) lines.push(dim(`  ${meta.join(" · ")}`, color))

	if (
		workspace.cpuMillicores !== undefined ||
		workspace.ramBytes !== undefined ||
		workspace.pvcSizeBytes !== undefined
	) {
		lines.push(
			dim(
				`  ${formatMillicores(workspace.cpuMillicores)} CPU · ${formatBytes(workspace.ramBytes)} memory · ${formatBytes(workspace.pvcSizeBytes)} storage`,
				color,
			),
		)
	}

	const connect = connectLines(workspace, env)
	if (connect.length > 0) {
		lines.push("")
		lines.push(...connect)
	}
	return lines
}

function serializeWorkspace(w: Workspace): Record<string, unknown> {
	return {
		id: w.id,
		alias: w.alias,
		...(w.description ? { description: w.description } : {}),
		status: w.status,
		...(w.cluster ? { cluster: w.cluster } : {}),
		...(w.clientType ? { clientType: w.clientType } : {}),
		...(w.templateName ? { templateName: w.templateName } : {}),
		...(w.uri ? { uri: w.uri } : {}),
		createdAt: w.createdAt.getTime() > 0 ? w.createdAt.toISOString() : undefined,
		resources: {
			cpuMillicores: w.cpuMillicores,
			ramBytes: w.ramBytes,
			pvcSizeBytes: w.pvcSizeBytes,
		},
	}
}

/**
 * Canonical harness-package entry: modules listed in the kimchi.commands
 * manifest must export run(args) (kimchi-dev:src/commands/package-commands.ts).
 * guardCommand maps usage/domain errors to exit codes 2/1, matching the
 * CLI registry.
 */
export const run: (args: string[], deps?: WorkspaceDeps) => Promise<number> = guardCommand(runWorkspace)
