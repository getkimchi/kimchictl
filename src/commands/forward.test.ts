import { afterEach, describe, expect, it, vi } from "vitest"
import type { ForwardSpec } from "../forward/spec.js"
import { captureConsole } from "../test-support.js"
import { runForward } from "./forward.js"
import { guardCommand } from "./guard.js"

const HOST = "ws-1.remote.kimchi.dev"
const guard = guardCommand(runForward)

afterEach(() => {
	vi.restoreAllMocks()
})

function makeDeps(exitCode = 0) {
	return {
		prepareHost: vi.fn(async (_name: string) => HOST),
		runSession: vi.fn(async (_host: string, _specs: ForwardSpec[]) => exitCode),
	}
}

describe("kimchictl forward", () => {
	it("prints start-only help without preparing a workspace", async () => {
		const deps = makeDeps()

		for (const args of [["help"], ["--help"], ["-h"]]) {
			const { lines } = captureConsole()
			expect(await guard(args, deps)).toBe(0)
			expect(lines[0]).toContain("kimchictl forward <workspace>")
			expect(lines.join("\n")).toContain("Ctrl-C")
			expect(lines.join("\n")).toContain("-L, --local")
			expect(lines.join("\n")).toContain("-R, --remote")
			expect(lines.join("\n")).toContain("127.0.0.1")
			expect(lines.join("\n")).not.toContain("IPv6")
		}
		expect(deps.prepareHost).not.toHaveBeenCalled()
		expect(deps.runSession).not.toHaveBeenCalled()
	})

	it("requires a workspace and at least one mapping", async () => {
		const deps = makeDeps()
		captureConsole()

		expect(await guard([], deps)).toBe(2)
		expect(await guard(["ws-1"], deps)).toBe(2)
		expect(deps.prepareHost).not.toHaveBeenCalled()
		expect(deps.runSession).not.toHaveBeenCalled()
	})

	it("rejects unknown flags and deferred subcommands before preparation", async () => {
		const deps = makeDeps()
		captureConsole()

		for (const args of [
			["ws-1", "18080:3002", "--output", "json"],
			["ws-1", "18080:3002", "--no-reconnect"],
			["list"],
			["stop", "fw_a1b2c3d4"],
		]) {
			expect(await guard(args, deps)).toBe(2)
		}
		expect(deps.prepareHost).not.toHaveBeenCalled()
		expect(deps.runSession).not.toHaveBeenCalled()
	})

	it("rejects invalid, duplicate, missing-value, and socket mappings before workspace lookup", async () => {
		const deps = makeDeps()
		captureConsole()

		for (const args of [
			["ws-1", "8080:0"],
			["ws-1", "3002", "3002:3003"],
			["ws-1", "-L"],
			["ws-1", "-L", "0:localhost:3000"],
			["ws-1", "-R", "8080:/tmp/app.sock"],
			["ws-1", "-L", "8080:localhost:3000", "-L", "0.0.0.0:8080:localhost:3001"],
			["ws-1", "3002", "-L", "127.0.0.1:3002:localhost:3003"],
		]) {
			expect(await guard(args, deps)).toBe(2)
		}
		expect(deps.prepareHost).not.toHaveBeenCalled()
		expect(deps.runSession).not.toHaveBeenCalled()
	})

	it("prepares the workspace once and preserves legacy positional mappings", async () => {
		const deps = makeDeps()
		const { lines } = captureConsole()

		const code = await guard(["ws-1", "18080:3002", "3001"], deps)

		expect(code).toBe(0)
		expect(deps.prepareHost).toHaveBeenCalledWith("ws-1", {})
		expect(deps.runSession).toHaveBeenCalledWith(HOST, [
			{
				direction: "local",
				bindAddress: "127.0.0.1",
				listenPort: 18080,
				targetHost: "127.0.0.1",
				targetPort: 3002,
			},
			{
				direction: "local",
				bindAddress: "127.0.0.1",
				listenPort: 3001,
				targetHost: "127.0.0.1",
				targetPort: 3001,
			},
		])
		expect(lines[0]).toContain("Forwarding ports; press Ctrl-C to stop")
		expect(lines).toContain(`  http://127.0.0.1:18080 -> 127.0.0.1:3002 on ${HOST}`)
		expect(lines).toContain(`  http://127.0.0.1:3001 -> 127.0.0.1:3001 on ${HOST}`)
		expect(lines.join("\n")).not.toContain("ready")
	})

	it("starts one session with repeatable short and long local and remote flags", async () => {
		const deps = makeDeps()
		const { lines } = captureConsole()

		const code = await guard(
			[
				"ws-1",
				"-L",
				"8080:app:3000",
				"--local",
				"0.0.0.0:8081:app.internal:3001",
				"-R",
				"9000:localhost:3000",
				"--remote",
				"*:9001:127.0.0.1:3001",
			],
			deps,
		)

		expect(code).toBe(0)
		expect(deps.prepareHost).toHaveBeenCalledTimes(1)
		expect(deps.runSession).toHaveBeenCalledTimes(1)
		expect(deps.runSession).toHaveBeenCalledWith(HOST, [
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
				targetHost: "app.internal",
				targetPort: 3001,
			},
			{
				direction: "remote",
				bindAddress: "127.0.0.1",
				listenPort: 9000,
				targetHost: "localhost",
				targetPort: 3000,
			},
			{
				direction: "remote",
				bindAddress: "*",
				listenPort: 9001,
				targetHost: "127.0.0.1",
				targetPort: 3001,
			},
		])
		expect(lines).toContain(`  http://127.0.0.1:8080 -> app:3000 on ${HOST}`)
		expect(lines).toContain(`  http://0.0.0.0:8081 -> app.internal:3001 on ${HOST}`)
		expect(lines).toContain(`  remote 127.0.0.1:9000 on ${HOST} -> localhost:3000 from this machine`)
		expect(lines).toContain(`  remote *:9001 on ${HOST} -> 127.0.0.1:3001 from this machine`)
	})

	it("prints wildcard local mappings without an automatic URL and preserves the SSH spec", async () => {
		const deps = makeDeps()
		const { lines } = captureConsole()

		const code = await guard(["ws-1", "-L", "*:8080:app:3000"], deps)

		expect(code).toBe(0)
		expect(lines).toContain(`  *:8080 -> app:3000 on ${HOST}`)
		expect(lines.join("\n")).not.toContain("http://")
		expect(deps.runSession).toHaveBeenCalledWith(HOST, [
			{
				direction: "local",
				bindAddress: "*",
				listenPort: 8080,
				targetHost: "app",
				targetPort: 3000,
			},
		])
	})

	it("propagates the foreground OpenSSH exit status", async () => {
		const deps = makeDeps(255)
		captureConsole()

		await expect(guard(["ws-1", "18080:3002"], deps)).resolves.toBe(255)
		expect(deps.runSession).toHaveBeenCalledTimes(1)
	})
})
