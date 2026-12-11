import { spawnSync } from "node:child_process"
import { apiOptionsForCredential } from "../api/options.js"
import { resolveWorkspace } from "../api/resolver.js"
import type { ApiOptions } from "../api/types.js"
import { waitForWorkspaceActive } from "../api/wait.js"
import { resolveCredential } from "../auth/resolve.js"
import {
	isSshIntegrationConfigured,
	isSshSetupDisabled,
	resolveSshDomain,
	resolveSshPaths,
	setupSshIntegration,
} from "./config.js"
import { resumeForConnect, workspaceIdFromRef } from "./tunnel.js"

/** Post-resume wait budget for a hibernated workspace to reach ACTIVE. */
const RESUME_WAIT_TIMEOUT_MS = 90_000

/**
 * Validate that native SSH integration is configured; set it up automatically
 * when missing (the "setup on use" half of the setup-on-install decision).
 * Returns false when auto-setup is disabled via KIMCHICTL_NO_SSH_SETUP.
 */
export async function ensureSshIntegration(options: {
	env?: NodeJS.ProcessEnv
	domain?: string
	/** Injection seams for tests. */
	setup?: typeof setupSshIntegration
	isConfigured?: typeof isSshIntegrationConfigured
}): Promise<boolean> {
	const env = options.env ?? process.env
	if (isSshSetupDisabled(env)) return false

	const paths = resolveSshPaths(env)
	const domain = resolveSshDomain(options.domain, env)
	const isConfigured = options.isConfigured ?? isSshIntegrationConfigured
	if (await isConfigured(paths, domain)) return true

	const setup = options.setup ?? setupSshIntegration
	const { notes } = await setup({ paths, domain })
	console.error("✓ SSH integration configured")
	for (const note of notes) console.error(`  ${note}`)
	console.error("  undo: kimchictl ssh setup --uninstall")
	return true
}

export interface SshWorkspaceOptions extends ApiOptions {
	env?: NodeJS.ProcessEnv
	sleep?: (ms: number) => Promise<void>
}

export interface SshConnectOptions extends SshWorkspaceOptions {
	/** Exec seam (tests): run system ssh, return its exit status. */
	exec?: (args: string[]) => number
}

function defaultExec(args: string[]): number {
	return spawnSync(args[0] ?? "ssh", args.slice(1), { stdio: "inherit", shell: false }).status ?? 1
}

/**
 * Ensure SSH integration and resolve a workspace to its fully qualified host,
 * resuming and waiting for a hibernated workspace when needed.
 */
export async function prepareWorkspaceHost(name: string, options: SshWorkspaceOptions = {}): Promise<string> {
	const env = options.env ?? process.env
	await ensureSshIntegration({ env })

	const credential = await resolveCredential(env)
	const key = credential.bearer
	const apiOptions = apiOptionsForCredential(credential, options)

	// Accepts "<alias>", "<alias>.<domain>", a UUID, or an alias prefix.
	const ref = workspaceIdFromRef(name)
	let workspace = await resolveWorkspace(key, ref, apiOptions)
	if (workspace.status === "suspended" || workspace.status === "initializing") {
		if (workspace.status === "suspended") {
			await resumeForConnect(key, workspace.id, { ...apiOptions, orgId: credential.organizationId })
		}
		process.stderr.write("  resuming…")
		workspace = await waitForWorkspaceActive(key, workspace.id, {
			...apiOptions,
			timeoutMs: RESUME_WAIT_TIMEOUT_MS,
			sleep: options.sleep,
			onTick: (elapsedSeconds) => process.stderr.write(`\r  resuming… ${elapsedSeconds}s`),
		})
		process.stderr.write("\n")
		if (workspace.status !== "active") {
			process.stderr.write(
				`  ⚠ workspace is ${workspace.status} — connecting anyway; ` +
					`if it fails, retry in a minute or check: kimchictl workspace get ${workspace.alias}\n`,
			)
		}
	}

	const domain = resolveSshDomain(undefined, env)
	return `${workspace.alias}.${domain}`
}

/**
 * Connect to a workspace with system ssh, using the same preparation as other
 * SSH-based commands. Extra args are passed to ssh as the remote command.
 */
export async function connectToWorkspace(
	name: string,
	remoteCommand: string[],
	options: SshConnectOptions = {},
): Promise<number> {
	const host = await prepareWorkspaceHost(name, options)
	return (options.exec ?? defaultExec)(["ssh", host, ...remoteCommand])
}
