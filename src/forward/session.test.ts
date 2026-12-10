import { EventEmitter } from "node:events"
import { afterEach, describe, expect, it, vi } from "vitest"
import { captureConsole } from "../test-support.js"
import { runForwardSession } from "./session.js"
import type { ForwardSpec } from "./spec.js"

const HOST = "ws-1.remote.kimchi.dev"
const SPECS: ForwardSpec[] = [
	{
		direction: "local",
		bindAddress: "127.0.0.1",
		listenPort: 18080,
		targetHost: "127.0.0.1",
		targetPort: 3002,
	},
	{
		direction: "remote",
		bindAddress: "127.0.0.1",
		listenPort: 9000,
		targetHost: "localhost",
		targetPort: 3000,
	},
]

afterEach(() => {
	vi.restoreAllMocks()
})

class FakeChild extends EventEmitter {
	readonly kill = vi.fn((_signal: NodeJS.Signals) => true)

	close(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
		this.emit("close", code, signal)
	}
}

class FakeSignals {
	private readonly listeners = new Map<string, Set<() => void>>()

	readonly on = (signal: string, listener: () => void): void => {
		const current = this.listeners.get(signal) ?? new Set<() => void>()
		current.add(listener)
		this.listeners.set(signal, current)
	}

	readonly off = (signal: string, listener: () => void): void => {
		this.listeners.get(signal)?.delete(listener)
	}

	emit(signal: string): void {
		for (const listener of this.listeners.get(signal) ?? []) listener()
	}

	count(signal: string): number {
		return this.listeners.get(signal)?.size ?? 0
	}
}

function makeSession() {
	const child = new FakeChild()
	const spawn = vi.fn(() => child)
	const signals = new FakeSignals()
	const timer = { unref: vi.fn() }
	const timerCallbacks: Array<() => void> = []
	const setTimer = vi.fn((callback: () => void, _ms: number) => {
		timerCallbacks.push(callback)
		return timer as unknown as ReturnType<typeof setTimeout>
	})
	const clearTimer = vi.fn()
	return { child, spawn, signals, timer, timerCallbacks, setTimer, clearTimer }
}

function runSession(session: ReturnType<typeof makeSession>) {
	return runForwardSession(HOST, SPECS, {
		spawn: session.spawn,
		onSignal: session.signals.on,
		offSignal: session.signals.off,
		setTimer: session.setTimer,
		clearTimer: session.clearTimer,
	})
}

describe("runForwardSession", () => {
	it("spawns OpenSSH once with inherited stdio and returns its exit status", async () => {
		const session = makeSession()

		const result = runSession(session)
		expect(session.spawn).toHaveBeenCalledWith(
			"ssh",
			expect.arrayContaining([
				"-N",
				"-T",
				"-L",
				"127.0.0.1:18080:127.0.0.1:3002",
				"-R",
				"127.0.0.1:9000:localhost:3000",
				HOST,
			]),
			{ stdio: "inherit", shell: false },
		)
		expect(session.signals.count("SIGINT")).toBe(1)
		expect(session.signals.count("SIGTERM")).toBe(1)

		session.child.close(0)
		await expect(result).resolves.toBe(0)
		expect(session.signals.count("SIGINT")).toBe(0)
		expect(session.signals.count("SIGTERM")).toBe(0)
		expect(session.spawn).toHaveBeenCalledTimes(1)
	})

	it("returns a nonzero OpenSSH bind failure without retrying", async () => {
		const session = makeSession()

		const result = runSession(session)
		session.child.close(255)

		await expect(result).resolves.toBe(255)
		expect(session.spawn).toHaveBeenCalledTimes(1)
	})

	it("handles a missing executable once, even when close follows error", async () => {
		const session = makeSession()
		const { errors } = captureConsole()

		const result = runSession(session)
		session.child.emit("error", new Error("spawn ssh ENOENT"))
		session.child.close(null)

		await expect(result).resolves.toBe(1)
		expect(errors.filter((line) => line.includes("spawn ssh ENOENT"))).toHaveLength(1)
		expect(session.signals.count("SIGINT")).toBe(0)
		expect(session.spawn).toHaveBeenCalledTimes(1)
	})

	it("handles a synchronous spawn failure", async () => {
		const session = makeSession()
		session.spawn.mockImplementation(() => {
			throw new Error("invalid spawn arguments")
		})
		const { errors } = captureConsole()

		await expect(
			runForwardSession(HOST, SPECS, {
				spawn: session.spawn,
				onSignal: session.signals.on,
				offSignal: session.signals.off,
			}),
		).resolves.toBe(1)
		expect(errors[0]).toContain("invalid spawn arguments")
		expect(session.signals.count("SIGINT")).toBe(0)
	})

	it("keeps SIGINT handling installed until cleanup and stops idempotently", async () => {
		const session = makeSession()

		const result = runSession(session)
		session.signals.emit("SIGINT")
		expect(session.signals.count("SIGINT")).toBe(1)
		session.signals.emit("SIGINT")

		expect(session.child.kill).toHaveBeenCalledTimes(1)
		expect(session.child.kill).toHaveBeenCalledWith("SIGINT")
		expect(session.setTimer).toHaveBeenCalledTimes(1)
		expect(session.timer.unref).toHaveBeenCalledTimes(1)

		session.child.close(null, "SIGINT")
		await expect(result).resolves.toBe(130)
		expect(session.clearTimer).toHaveBeenCalledTimes(1)
		expect(session.signals.count("SIGINT")).toBe(0)
		expect(session.signals.count("SIGTERM")).toBe(0)
	})

	it("stops on SIGTERM without starting another OpenSSH process", async () => {
		const session = makeSession()

		const result = runSession(session)
		session.signals.emit("SIGTERM")
		session.child.close(null, "SIGTERM")

		await expect(result).resolves.toBe(143)
		expect(session.child.kill).toHaveBeenCalledWith("SIGTERM")
		expect(session.spawn).toHaveBeenCalledTimes(1)
	})

	it("escalates a stuck child to SIGKILL after the bounded shutdown timeout", async () => {
		const session = makeSession()

		const result = runSession(session)
		session.signals.emit("SIGINT")
		session.timerCallbacks[0]?.()

		expect(session.child.kill).toHaveBeenNthCalledWith(2, "SIGKILL")
		session.child.close(null, "SIGKILL")
		await expect(result).resolves.toBe(130)
		expect(session.spawn).toHaveBeenCalledTimes(1)
	})
})
