import { runForwardSession } from "../forward/session.js"
import type { ForwardSpec } from "../forward/spec.js"
import { parseForwardSpecs } from "../forward/spec.js"
import { prepareWorkspaceHost, type SshWorkspaceOptions } from "../ssh/connect.js"
import { parseFlags, UsageError } from "./flags.js"
import { guardCommand } from "./guard.js"

const USAGE = `Usage:
  kimchictl forward <workspace> <local>:<remote> [...]  Forward local ports to a workspace
  kimchictl forward <workspace> <port> [...]            Use the same local and remote port

The command runs in the foreground. Press Ctrl-C to stop all of its forwards.`

export interface ForwardDeps extends SshWorkspaceOptions {
	/** Injection seams for command tests. */
	prepareHost?: typeof prepareWorkspaceHost
	runSession?: typeof runForwardSession
}

/** Start one foreground OpenSSH process owning all requested local forwards. */
export async function runForward(args: string[], deps: ForwardDeps = {}): Promise<number> {
	if (args[0] === "help") {
		console.log(USAGE)
		return 0
	}

	const { values, positionals } = parseFlags("forward", args, {})
	if (values.help) {
		console.log(USAGE)
		return 0
	}

	const [workspace, ...mappings] = positionals
	if (workspace === undefined) {
		throw new UsageError("kimchictl forward: expected a workspace and at least one port mapping")
	}
	const specs: ForwardSpec[] = parseForwardSpecs(mappings)
	const { prepareHost = prepareWorkspaceHost, runSession = runForwardSession, ...sshOptions } = deps
	const host = await prepareHost(workspace, sshOptions)

	console.log("Forwarding ports; press Ctrl-C to stop:")
	for (const spec of specs) {
		console.log(`  http://127.0.0.1:${spec.localPort} -> 127.0.0.1:${spec.remotePort} on ${host}`)
	}
	return runSession(host, specs)
}

/** Canonical harness-package entry. */
export const run: (args: string[], deps?: ForwardDeps) => Promise<number> = guardCommand(runForward)
