import { UsageError } from "../commands/flags.js"

const PORT_PATTERN = /^\d+$/
const LEGACY_MAPPING_USAGE = "expected <local>:<remote> or <port> with numeric ports in the range 1-65535"
const FLAG_MAPPING_USAGE = "expected [bind_address:]port:host:hostport with numeric ports in the range 1-65535"
export const DEFAULT_BIND_ADDRESS = "127.0.0.1"

export type ForwardDirection = "local" | "remote"

export interface ForwardSpec {
	direction: ForwardDirection
	bindAddress: string
	listenPort: number
	targetHost: string
	targetPort: number
}

function invalidMapping(value: string, usage = LEGACY_MAPPING_USAGE): UsageError {
	return new UsageError(`kimchictl forward: invalid mapping "${value}"; ${usage}`)
}

function parsePort(value: string, mapping: string, usage = LEGACY_MAPPING_USAGE): number {
	if (!PORT_PATTERN.test(value)) throw invalidMapping(mapping, usage)
	const port = Number(value)
	if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw invalidMapping(mapping, usage)
	return port
}

/** Reject duplicate listener ports per direction, including bind aliases and wildcard overlap. */
export function validateForwardSpecs(specs: ForwardSpec[]): void {
	const listeners = new Set<string>()
	for (const spec of specs) {
		const key = `${spec.direction}:${spec.listenPort}`
		if (listeners.has(key)) {
			throw new UsageError(
				`kimchictl forward: duplicate ${spec.direction} port ${spec.listenPort}; each ${spec.direction} listener port must be unique`,
			)
		}
		listeners.add(key)
	}
}

function legacySpec(listenPort: number, targetPort: number): ForwardSpec {
	return {
		direction: "local",
		bindAddress: DEFAULT_BIND_ADDRESS,
		listenPort,
		targetHost: DEFAULT_BIND_ADDRESS,
		targetPort,
	}
}

/** Parse same-port and explicit local:remote mappings, rejecting duplicate local listeners. */
export function parseForwardSpecs(values: string[]): ForwardSpec[] {
	if (values.length === 0) {
		throw new UsageError(`kimchictl forward: expected at least one port mapping; ${LEGACY_MAPPING_USAGE}`)
	}

	const specs = values.map((value) => {
		const parts = value.split(":")
		if (parts.length === 1) {
			const port = parsePort(value, value)
			return legacySpec(port, port)
		}
		if (parts.length === 2) {
			return legacySpec(parsePort(parts[0] ?? "", value), parsePort(parts[1] ?? "", value))
		}
		throw invalidMapping(value)
	})
	validateForwardSpecs(specs)
	return specs
}

function validateAddress(address: string, mapping: string): void {
	if (address.length === 0 || /\s/.test(address) || address.includes("[") || address.includes("]")) {
		throw invalidMapping(mapping, FLAG_MAPPING_USAGE)
	}
}

/** Parse repeatable -L/-R TCP mappings with OpenSSH bind and target syntax. */
export function parseForwardFlagSpecs(values: string[], direction: ForwardDirection): ForwardSpec[] {
	const specs = values.map((value) => {
		if (value.includes("/")) throw invalidMapping(value, FLAG_MAPPING_USAGE)
		const parts = value.split(":")
		let bindAddress: string
		let listenPort: string
		let targetHost: string
		let targetPort: string
		if (parts.length === 3) {
			bindAddress = DEFAULT_BIND_ADDRESS
			;[listenPort, targetHost, targetPort] = parts as [string, string, string]
		} else if (parts.length === 4) {
			;[bindAddress, listenPort, targetHost, targetPort] = parts as [string, string, string, string]
		} else {
			throw invalidMapping(value, FLAG_MAPPING_USAGE)
		}

		validateAddress(bindAddress, value)
		validateAddress(targetHost, value)
		return {
			direction,
			bindAddress,
			listenPort: parsePort(listenPort, value, FLAG_MAPPING_USAGE),
			targetHost,
			targetPort: parsePort(targetPort, value, FLAG_MAPPING_USAGE),
		}
	})
	validateForwardSpecs(specs)
	return specs
}

/** Build one shell-free system OpenSSH invocation for all local and remote forwards. */
export function buildOpenSshArgs(host: string, specs: ForwardSpec[]): string[] {
	const args = [
		"ssh",
		"-N",
		"-T",
		"-S",
		"none",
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
		args.push(
			spec.direction === "local" ? "-L" : "-R",
			`${spec.bindAddress}:${spec.listenPort}:${spec.targetHost}:${spec.targetPort}`,
		)
	}
	args.push(host)
	return args
}
