import { describe, expect, it } from "vitest"
import { UsageError } from "../commands/flags.js"
import {
	buildOpenSshArgs,
	type ForwardSpec,
	parseForwardFlagSpecs,
	parseForwardSpecs,
	validateForwardSpecs,
} from "./spec.js"

const local = (listenPort: number, targetPort: number): ForwardSpec => ({
	direction: "local",
	bindAddress: "127.0.0.1",
	listenPort,
	targetHost: "127.0.0.1",
	targetPort,
})

describe("legacy positional mappings", () => {
	it("parses explicit, same-port, and multiple mappings in order", () => {
		expect(parseForwardSpecs(["18080:3002", "3001", "15432:5432"])).toEqual([
			local(18080, 3002),
			local(3001, 3001),
			local(15432, 5432),
		])
	})

	it("accepts the inclusive port boundaries", () => {
		expect(parseForwardSpecs(["1:65535"])).toEqual([local(1, 65535)])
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

describe("OpenSSH -L and -R mappings", () => {
	it("applies loopback defaults and preserves explicit IPv4, hostname, and wildcard addresses", () => {
		expect(
			parseForwardFlagSpecs(
				["8080:app:3000", "0.0.0.0:8081:api.internal:3001", "localhost:8082:127.0.0.1:3002", "*:8083:localhost:3003"],
				"local",
			),
		).toEqual([
			{
				direction: "local",
				bindAddress: "127.0.0.1",
				listenPort: 8080,
				targetHost: "app",
				targetPort: 3000,
			},
			{
				direction: "local",
				bindAddress: "0.0.0.0",
				listenPort: 8081,
				targetHost: "api.internal",
				targetPort: 3001,
			},
			{
				direction: "local",
				bindAddress: "localhost",
				listenPort: 8082,
				targetHost: "127.0.0.1",
				targetPort: 3002,
			},
			{
				direction: "local",
				bindAddress: "*",
				listenPort: 8083,
				targetHost: "localhost",
				targetPort: 3003,
			},
		])
	})

	it("accepts inclusive port boundaries in flagged mappings", () => {
		expect(parseForwardFlagSpecs(["1:host:65535"], "local")).toEqual([
			{
				direction: "local",
				bindAddress: "127.0.0.1",
				listenPort: 1,
				targetHost: "host",
				targetPort: 65535,
			},
		])
	})

	it("parses reverse mappings independently of local mappings", () => {
		expect(parseForwardFlagSpecs(["9000:localhost:3000"], "remote")).toEqual([
			{
				direction: "remote",
				bindAddress: "127.0.0.1",
				listenPort: 9000,
				targetHost: "localhost",
				targetPort: 3000,
			},
		])
	})

	it.each([
		"",
		"8080:localhost",
		"0.0.0.0:8080:localhost",
		"1:2:3:4:5",
		"0.0.0.0:0:localhost:80",
		"0.0.0.0:65536:localhost:80",
		"localhost:8080::80",
		"localhost:8080:host:0",
		"[]:8080:localhost:80",
		"[::1]:8080:[::1]:3000",
		"[::1:8080:localhost:80",
		"::1:8080:localhost:80",
		"[::1]junk:8080:localhost:80",
		"localhost:8080:/tmp/app.sock",
		"/tmp/local.sock:localhost:80",
		"localhost:8080:host:80/path",
	])("rejects unsupported or malformed TCP mapping %j", (value) => {
		expect(() => parseForwardFlagSpecs([value], "local")).toThrow(UsageError)
		expect(() => parseForwardFlagSpecs([value], "local")).toThrow("1-65535")
	})

	it("rejects duplicate listener ports across bind aliases and wildcards in each direction", () => {
		expect(() => parseForwardFlagSpecs(["8080:app:80", "0.0.0.0:8080:app:81"], "local")).toThrow(
			"duplicate local port 8080",
		)
		expect(() => parseForwardFlagSpecs(["9000:app:80", "*:9000:app:81"], "remote")).toThrow(
			"duplicate remote port 9000",
		)
	})

	it("allows the same listener port number in opposite directions", () => {
		expect(() => validateForwardSpecs([local(8080, 3000), { ...local(8080, 3000), direction: "remote" }])).not.toThrow()
	})
})

describe("buildOpenSshArgs", () => {
	it("builds one exact argument array containing mixed local and remote forwards", () => {
		const specs = [
			...parseForwardFlagSpecs(["8080:app:3000", "localhost:8081:127.0.0.1:3001"], "local"),
			...parseForwardFlagSpecs(["*:9000:localhost:9001"], "remote"),
		]
		expect(buildOpenSshArgs("ws-1.remote.kimchi.dev", specs)).toEqual([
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
			"-L",
			"127.0.0.1:8080:app:3000",
			"-L",
			"localhost:8081:127.0.0.1:3001",
			"-R",
			"*:9000:localhost:9001",
			"ws-1.remote.kimchi.dev",
		])
	})

	it("preserves the legacy local forward argument", () => {
		expect(buildOpenSshArgs("ws-1", parseForwardSpecs(["18080:3002"]))).toContain("127.0.0.1:18080:127.0.0.1:3002")
	})
})
