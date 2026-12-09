import { UsageError } from "../commands/flags.js"

const PORT_PATTERN = /^\d+$/
const MAPPING_USAGE = "expected <local>:<remote> or <port> with numeric ports in the range 1-65535"

export interface ForwardSpec {
	localPort: number
	remotePort: number
}

function invalidMapping(value: string): UsageError {
	return new UsageError(`kimchictl forward: invalid mapping "${value}"; ${MAPPING_USAGE}`)
}

function parsePort(value: string, mapping: string): number {
	if (!PORT_PATTERN.test(value)) throw invalidMapping(mapping)
	const port = Number(value)
	if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw invalidMapping(mapping)
	return port
}

/** Parse same-port and explicit local:remote mappings, rejecting duplicate listeners. */
export function parseForwardSpecs(values: string[]): ForwardSpec[] {
	if (values.length === 0) {
		throw new UsageError(`kimchictl forward: expected at least one port mapping; ${MAPPING_USAGE}`)
	}

	const specs = values.map((value) => {
		const parts = value.split(":")
		if (parts.length === 1) {
			const port = parsePort(value, value)
			return { localPort: port, remotePort: port }
		}
		if (parts.length === 2) {
			return {
				localPort: parsePort(parts[0] ?? "", value),
				remotePort: parsePort(parts[1] ?? "", value),
			}
		}
		throw invalidMapping(value)
	})

	const localPorts = new Set<number>()
	for (const spec of specs) {
		if (localPorts.has(spec.localPort)) {
			throw new UsageError(`kimchictl forward: duplicate local port ${spec.localPort}; each local port must be unique`)
		}
		localPorts.add(spec.localPort)
	}
	return specs
}

/** Build a shell-free system OpenSSH invocation with loopback-only forwarding. */
export function buildOpenSshArgs(host: string, specs: ForwardSpec[]): string[] {
	const args = [
		"ssh",
		"-N",
		"-T",
		"-o",
		"BatchMode=yes",
		"-o",
		"ExitOnForwardFailure=yes",
		"-o",
		"GatewayPorts=no",
		"-o",
		"ServerAliveInterval=15",
		"-o",
		"ServerAliveCountMax=3",
	]
	for (const spec of specs) {
		args.push("-L", `127.0.0.1:${spec.localPort}:127.0.0.1:${spec.remotePort}`)
	}
	args.push(host)
	return args
}
