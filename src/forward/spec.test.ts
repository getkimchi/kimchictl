import { describe, expect, it } from "vitest"
import { UsageError } from "../commands/flags.js"
import { buildOpenSshArgs, parseForwardSpecs } from "./spec.js"

describe("parseForwardSpecs", () => {
	it("parses explicit, same-port, and multiple mappings in order", () => {
		expect(parseForwardSpecs(["18080:3002", "3001", "15432:5432"])).toEqual([
			{ localPort: 18080, remotePort: 3002 },
			{ localPort: 3001, remotePort: 3001 },
			{ localPort: 15432, remotePort: 5432 },
		])
	})

	it("accepts the inclusive port boundaries", () => {
		expect(parseForwardSpecs(["1:65535"])).toEqual([{ localPort: 1, remotePort: 65535 }])
	})

	it.each([
		"",
		"0",
		"65536",
		"0:80",
		"8080:0",
		"65536:80",
		"8080:65536",
		"-1:80",
		"+1:80",
		"1e2:80",
		"80.5:80",
		"abc:80",
		"8080:",
		":8080",
		"127.0.0.1:8080:80",
		"1:2:3",
	])("rejects malformed or out-of-range mapping %j", (value) => {
		expect(() => parseForwardSpecs([value])).toThrow(UsageError)
		expect(() => parseForwardSpecs([value])).toThrow("1-65535")
	})

	it("requires at least one mapping", () => {
		expect(() => parseForwardSpecs([])).toThrow("at least one port mapping")
	})

	it("rejects duplicate local listeners even for different remote ports", () => {
		expect(() => parseForwardSpecs(["3002", "3002:3003"])).toThrow("duplicate local port 3002")
	})
})

describe("buildOpenSshArgs", () => {
	it("builds one exact, loopback-only OpenSSH argument array for all mappings", () => {
		expect(
			buildOpenSshArgs("ws-1.remote.kimchi.dev", [
				{ localPort: 18080, remotePort: 3002 },
				{ localPort: 15432, remotePort: 5432 },
			]),
		).toEqual([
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
			"-L",
			"127.0.0.1:18080:127.0.0.1:3002",
			"-L",
			"127.0.0.1:15432:127.0.0.1:5432",
			"ws-1.remote.kimchi.dev",
		])
	})
})
