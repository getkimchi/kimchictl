import { spawn } from "node:child_process"
import { buildOpenSshArgs, type ForwardSpec } from "./spec.js"

const SHUTDOWN_TIMEOUT_MS = 5_000
const FORWARD_SIGNALS = ["SIGINT", "SIGTERM"] as const

type ForwardSignal = (typeof FORWARD_SIGNALS)[number]
type Timer = ReturnType<typeof setTimeout>

export interface ForwardChild {
	once(event: "error", listener: (error: Error) => void): this
	once(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
	kill(signal: NodeJS.Signals): boolean
}

export interface ForwardSessionDeps {
	spawn?: (command: string, args: string[], options: { stdio: "inherit"; shell: false }) => ForwardChild
	onSignal?: (signal: ForwardSignal, listener: () => void) => void
	offSignal?: (signal: ForwardSignal, listener: () => void) => void
	setTimer?: (callback: () => void, ms: number) => Timer
	clearTimer?: (timer: Timer) => void
	shutdownTimeoutMs?: number
}

const defaultSpawn: NonNullable<ForwardSessionDeps["spawn"]> = (command, args, options) => spawn(command, args, options)

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

function reportSpawnError(error: unknown): void {
	console.error(`kimchictl forward: failed to start ssh: ${errorMessage(error)}`)
}

/** Run exactly one foreground OpenSSH process and own its complete lifetime. */
export async function runForwardSession(
	host: string,
	specs: ForwardSpec[],
	deps: ForwardSessionDeps = {},
): Promise<number> {
	const args = buildOpenSshArgs(host, specs)
	const spawnSsh = deps.spawn ?? defaultSpawn
	const onSignal = deps.onSignal ?? ((signal: ForwardSignal, listener: () => void) => process.once(signal, listener))
	const offSignal = deps.offSignal ?? ((signal: ForwardSignal, listener: () => void) => process.off(signal, listener))
	const setTimer = deps.setTimer ?? setTimeout
	const clearTimer = deps.clearTimer ?? clearTimeout

	let child: ForwardChild
	try {
		child = spawnSsh(args[0] ?? "ssh", args.slice(1), { stdio: "inherit", shell: false })
	} catch (error) {
		reportSpawnError(error)
		return 1
	}

	return new Promise((resolve) => {
		let settled = false
		let stoppingSignal: ForwardSignal | undefined
		let forceTimer: Timer | undefined
		const signalListeners = new Map<ForwardSignal, () => void>()

		const clearForceTimer = () => {
			if (forceTimer === undefined) return
			clearTimer(forceTimer)
			forceTimer = undefined
		}

		const removeSignalListeners = () => {
			for (const [signal, listener] of signalListeners) offSignal(signal, listener)
			signalListeners.clear()
		}

		const finish = (code: number) => {
			if (settled) return
			settled = true
			clearForceTimer()
			removeSignalListeners()
			resolve(code)
		}

		const requestStop = (signal: ForwardSignal) => {
			if (settled || stoppingSignal !== undefined) return
			stoppingSignal = signal
			forceTimer = setTimer(() => {
				if (!settled) child.kill("SIGKILL")
			}, deps.shutdownTimeoutMs ?? SHUTDOWN_TIMEOUT_MS)
			forceTimer.unref()
			child.kill(signal)
		}

		for (const signal of FORWARD_SIGNALS) {
			const listener = () => requestStop(signal)
			signalListeners.set(signal, listener)
			onSignal(signal, listener)
		}

		child.once("error", (error) => {
			reportSpawnError(error)
			finish(1)
		})
		child.once("close", (code) => {
			if (stoppingSignal !== undefined) {
				finish(stoppingSignal === "SIGINT" ? 130 : 143)
				return
			}
			finish(code ?? 1)
		})
	})
}
