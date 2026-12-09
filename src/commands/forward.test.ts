import { afterEach, describe, expect, it, vi } from "vitest"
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
		runSession: vi.fn(async (_host: string, _specs: Array<{ localPort: number; remotePort: number }>) => exitCode),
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

	it("rejects invalid and duplicate mappings before workspace lookup", async () => {
		const deps = makeDeps()
		captureConsole()

		expect(await guard(["ws-1", "8080:0"], deps)).toBe(2)
		expect(await guard(["ws-1", "3002", "3002:3003"], deps)).toBe(2)
		expect(deps.prepareHost).not.toHaveBeenCalled()
		expect(deps.runSession).not.toHaveBeenCalled()
	})

	it("prepares the workspace once and starts one session with all mappings", async () => {
		const deps = makeDeps()
		const { lines } = captureConsole()

		const code = await guard(["ws-1", "18080:3002", "3001"], deps)

		expect(code).toBe(0)
		expect(deps.prepareHost).toHaveBeenCalledWith("ws-1", {})
		expect(deps.runSession).toHaveBeenCalledWith(HOST, [
			{ localPort: 18080, remotePort: 3002 },
			{ localPort: 3001, remotePort: 3001 },
		])
		expect(lines[0]).toContain("Forwarding ports; press Ctrl-C to stop")
		expect(lines).toContain(`  http://127.0.0.1:18080 -> 127.0.0.1:3002 on ${HOST}`)
		expect(lines).toContain(`  http://127.0.0.1:3001 -> 127.0.0.1:3001 on ${HOST}`)
		expect(lines.join("\n")).not.toContain("ready")
	})

	it("propagates the foreground OpenSSH exit status", async () => {
		const deps = makeDeps(255)
		captureConsole()

		await expect(guard(["ws-1", "18080:3002"], deps)).resolves.toBe(255)
		expect(deps.runSession).toHaveBeenCalledTimes(1)
	})
})
