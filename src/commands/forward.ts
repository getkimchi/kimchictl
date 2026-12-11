import { runForwardSession } from "../forward/session.js"
import type { ForwardSpec } from "../forward/spec.js"
import { parseForwardFlagSpecs, parseForwardSpecs, validateForwardSpecs } from "../forward/spec.js"
import { prepareWorkspaceHost, type SshWorkspaceOptions } from "../ssh/connect.js"
import { parseFlags, UsageError } from "./flags.js"
import { guardCommand } from "./guard.js"

const USAGE = `Usage:
  kimchictl forward <workspace> <local>:<remote> [...]  Forward local ports to a workspace
  kimchictl forward <workspace> <port> [...]            Use the same local and remote port
  kimchictl forward <workspace> -L [bind_address:]port:host:hostport [...]
  kimchictl forward <workspace> -R [bind_address:]port:host:hostport [...]

Options:
  -L, --local   Listen on this machine and connect to the target from the workspace.
  -R, --remote  Listen in the workspace and connect to the target from this machine.

Repeat -L and -R to add TCP forwards. Omitted bind addresses default to 127.0.0.1.
Each listener port must be unique within its direction (-L or -R), regardless of bind address.
Use '*' to listen on every interface.
Non-loopback -R binds also require the workspace sshd GatewayPorts policy to allow them.

The command runs in the foreground. Press Ctrl-C to stop all of its forwards.`

export interface ForwardDeps extends SshWorkspaceOptions {
	/** Injection seams for command tests. */
	prepareHost?: typeof prepareWorkspaceHost
	runSession?: typeof runForwardSession
}

/** Start one foreground OpenSSH process owning all requested local and remote forwards. */
export async function runForward(args: string[], deps: ForwardDeps = {}): Promise<number> {
	if (args[0] === "help") {
		console.log(USAGE)
		return 0
	}

	const { values, positionals } = parseFlags("forward", args, {
		local: { type: "string", short: "L", multiple: true },
		remote: { type: "string", short: "R", multiple: true },
	})
	if (values.help) {
		console.log(USAGE)
		return 0
	}

	const [workspace, ...mappings] = positionals
	if (workspace === undefined) {
		throw new UsageError("kimchictl forward: expected a workspace and at least one port mapping")
	}
	const localMappings = (Array.isArray(values.local) ? values.local : []).filter(
		(value): value is string => typeof value === "string",
	)
	const remoteMappings = (Array.isArray(values.remote) ? values.remote : []).filter(
		(value): value is string => typeof value === "string",
	)
	const specs: ForwardSpec[] = [
		...(mappings.length > 0 ? parseForwardSpecs(mappings) : []),
		...parseForwardFlagSpecs(localMappings, "local"),
		...parseForwardFlagSpecs(remoteMappings, "remote"),
	]
	if (specs.length === 0) {
		throw new UsageError("kimchictl forward: expected at least one port mapping or -L/-R forward")
	}
	validateForwardSpecs(specs)

	const { prepareHost = prepareWorkspaceHost, runSession = runForwardSession, ...sshOptions } = deps
	const host = await prepareHost(workspace, sshOptions)

	console.log("Forwarding ports; press Ctrl-C to stop:")
	for (const spec of specs) {
		const listen = `${spec.bindAddress}:${spec.listenPort}`
		const target = `${spec.targetHost}:${spec.targetPort}`
		if (spec.direction === "local") {
			const displayedListen = spec.bindAddress === "*" ? listen : `http://${listen}`
			console.log(`  ${displayedListen} -> ${target} on ${host}`)
		} else {
			console.log(`  remote ${listen} on ${host} -> ${target} from this machine`)
		}
	}
	return runSession(host, specs)
}

/** Canonical harness-package entry. */
export const run: (args: string[], deps?: ForwardDeps) => Promise<number> = guardCommand(runForward)
