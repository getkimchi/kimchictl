import { readFileSync, statSync, writeFileSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanupTempDirs, makeTempDir } from "../test-support.js"
import {
	isSshIntegrationConfigured,
	resolveProxyCommandTarget,
	resolveSshDomain,
	resolveSshPaths,
	SSH_INCLUDE_BEGIN,
	type SshPaths,
	setupSshIntegration,
	sshConfigContent,
	sshHostPatterns,
	uninstallSshIntegration,
} from "./config.js"

afterEach(() => {
	cleanupTempDirs()
	vi.unstubAllEnvs()
})

function makePaths(): { root: string; paths: SshPaths } {
	const root = makeTempDir()
	return {
		root,
		paths: {
			home: join(root, ".kimchictl"),
			sshConfig: join(root, ".kimchictl", "ssh_config"),
			knownHosts: join(root, ".kimchictl", "known_hosts"),
			userSshConfig: join(root, ".ssh", "config"),
		},
	}
}

const DOMAIN = "remote.kimchi.dev"

describe("setupSshIntegration", () => {
	it("writes ssh_config (0600) and prepends the Include block", async () => {
		const { paths } = makePaths()

		const target = resolveProxyCommandTarget()
		const { notes } = await setupSshIntegration({ paths, domain: DOMAIN })

		const generated = readFileSync(paths.sshConfig, "utf-8")
		expect(generated).toBe(sshConfigContent(DOMAIN, paths.knownHosts, target))
		expect(statSync(paths.sshConfig).mode & 0o777).toBe(0o600)

		const userConfig = readFileSync(paths.userSshConfig, "utf-8")
		expect(userConfig).toBe(`${SSH_INCLUDE_BEGIN}\nInclude ${paths.sshConfig}\n# <<< kimchictl managed include <<<\n`)
		expect(notes).toEqual([
			`wrote ${paths.sshConfig} (Host *.${DOMAIN} *.remote.*.kimchi.dev)`,
			`added Include block to ${paths.userSshConfig}`,
		])
	})

	it("keeps the Include above existing user Host blocks (first match wins)", async () => {
		const { paths } = makePaths()
		await mkdir(join(paths.userSshConfig, ".."), { recursive: true })
		writeFileSync(paths.userSshConfig, "Host example\n    HostName example.com\n")

		await setupSshIntegration({ paths, domain: DOMAIN })

		const userConfig = readFileSync(paths.userSshConfig, "utf-8")
		expect(userConfig.startsWith(SSH_INCLUDE_BEGIN)).toBe(true)
		expect(userConfig).toContain("Host example\n    HostName example.com\n")
	})

	it("is idempotent (second run produces no notes, no duplicate block)", async () => {
		const { paths } = makePaths()

		await setupSshIntegration({ paths, domain: DOMAIN })
		const { notes } = await setupSshIntegration({ paths, domain: DOMAIN })

		expect(notes).toEqual([])
		const userConfig = readFileSync(paths.userSshConfig, "utf-8")
		expect(userConfig.split(SSH_INCLUDE_BEGIN).length - 1).toBe(1)
	})

	it("replaces a stale managed block pointing at a different path", async () => {
		const { paths } = makePaths()
		await setupSshIntegration({ paths, domain: DOMAIN })

		const moved = { ...paths, home: join(paths.home, "moved"), sshConfig: join(paths.home, "moved", "ssh_config") }
		const { notes } = await setupSshIntegration({ paths: moved, domain: DOMAIN })

		const userConfig = readFileSync(paths.userSshConfig, "utf-8")
		expect(userConfig).toContain(`Include ${moved.sshConfig}`)
		expect(userConfig).not.toContain(`Include ${paths.sshConfig}`)
		expect(notes).toContain(`updated stale Include block in ${paths.userSshConfig}`)
	})

	it("warns about a conflicting kap-managed block", async () => {
		const { paths } = makePaths()
		await mkdir(join(paths.userSshConfig, ".."), { recursive: true })
		writeFileSync(
			paths.userSshConfig,
			"# >>> kap managed include >>>\nInclude /home/x/.config/kap/ssh_config\n# <<< kap managed include <<<\n",
		)

		const { notes } = await setupSshIntegration({ paths, domain: DOMAIN })

		expect(notes.some((n) => n.includes("kap-managed"))).toBe(true)
	})
})

describe("uninstallSshIntegration", () => {
	it("removes the block and the generated ssh_config, keeping other content", async () => {
		const { paths } = makePaths()
		await mkdir(join(paths.userSshConfig, ".."), { recursive: true })
		writeFileSync(paths.userSshConfig, "Host example\n    HostName example.com\n")
		await setupSshIntegration({ paths, domain: DOMAIN })

		const { notes } = await uninstallSshIntegration({ paths })

		const userConfig = readFileSync(paths.userSshConfig, "utf-8")
		expect(userConfig).not.toContain("kimchictl managed include")
		expect(userConfig).toContain("Host example")
		expect(notes).toEqual([`removed Include block from ${paths.userSshConfig}`, `removed ${paths.sshConfig}`])
	})

	it("is a no-op when nothing was configured", async () => {
		const { paths } = makePaths()
		const { notes } = await uninstallSshIntegration({ paths })
		expect(notes).toEqual([])
	})
})

describe("isSshIntegrationConfigured", () => {
	it("false before setup, true after, false again on domain drift", async () => {
		const { paths } = makePaths()

		expect(await isSshIntegrationConfigured(paths, DOMAIN)).toBe(false)
		await setupSshIntegration({ paths, domain: DOMAIN })
		expect(await isSshIntegrationConfigured(paths, DOMAIN)).toBe(true)
		// Endpoint changed → different wildcard domain → re-setup needed.
		expect(await isSshIntegrationConfigured(paths, "remote.dev.example.com")).toBe(false)
	})

	it("re-triggers setup when the ProxyCommand target drifted (binary moved)", async () => {
		const { paths } = makePaths()

		await setupSshIntegration({ paths, domain: DOMAIN, proxyTarget: "/old/location/kimchictl" })

		expect(await isSshIntegrationConfigured(paths, DOMAIN, "/new/location/kimchictl")).toBe(false)
		expect(await isSshIntegrationConfigured(paths, DOMAIN, "/old/location/kimchictl")).toBe(true)
	})
})

describe("sshConfigContent / sshHostPatterns", () => {
	it("matches the production domain and its wildcard region alias", () => {
		expect(sshHostPatterns("remote.kimchi.dev")).toEqual(["remote.kimchi.dev", "remote.*.kimchi.dev"])
		expect(sshConfigContent("remote.kimchi.dev", "/kh", "kimchictl")).toContain(
			"Host *.remote.kimchi.dev *.remote.*.kimchi.dev\n",
		)
	})

	it("keeps derived and custom domains single-region (no alias guessing)", () => {
		for (const domain of ["remote.dev.kimchi.dev", "custom.example"]) {
			expect(sshHostPatterns(domain)).toEqual([domain])
			expect(sshConfigContent(domain, "/kh", "kimchictl")).toContain(`Host *.${domain}\n`)
		}
	})
})

describe("resolveSshDomain", () => {
	it("defaults to remote.kimchi.dev", () => {
		vi.stubEnv("KIMCHI_REMOTE_ENDPOINT", "")
		vi.stubEnv("KIMCHICTL_SSH_DOMAIN", "")
		expect(resolveSshDomain()).toBe("remote.kimchi.dev")
	})

	it("derives from an endpoint override (app.X → remote.X)", () => {
		expect(
			resolveSshDomain(undefined, { KIMCHI_REMOTE_ENDPOINT: "https://app.dev.kimchi.dev/api" } as NodeJS.ProcessEnv),
		).toBe("remote.dev.kimchi.dev")
	})

	it("honors explicit flag and env override before derivation", () => {
		expect(
			resolveSshDomain("custom.example", {
				KIMCHI_REMOTE_ENDPOINT: "https://app.dev.kimchi.dev/api",
			} as NodeJS.ProcessEnv),
		).toBe("custom.example")
		expect(resolveSshDomain(undefined, { KIMCHICTL_SSH_DOMAIN: "env.example" } as NodeJS.ProcessEnv)).toBe(
			"env.example",
		)
	})
})

describe("resolveProxyCommandTarget", () => {
	it("uses the compiled binary's own path when named like kimchictl", () => {
		expect(resolveProxyCommandTarget("/usr/local/bin/kimchictl")).toBe("/usr/local/bin/kimchictl")
		expect(resolveProxyCommandTarget("/opt/kimchictl-v1.2.3")).toBe("/opt/kimchictl-v1.2.3")
	})

	it("pins the kimchi harness binary when running as an installed package", () => {
		expect(resolveProxyCommandTarget("/usr/local/bin/kimchi")).toBe("/usr/local/bin/kimchi")
		expect(resolveProxyCommandTarget("/opt/kimchi-1.2.3")).toBe("/opt/kimchi-1.2.3")
	})

	it("pins the runtime + absolute entry script under node/bun (no PATH reliance)", () => {
		expect(resolveProxyCommandTarget("/usr/local/bin/node", "/opt/app/dist/cli.js")).toBe(
			"/usr/local/bin/node /opt/app/dist/cli.js",
		)
		// Relative entries resolve to absolute so the config works from any cwd.
		expect(resolveProxyCommandTarget("/usr/bin/bun", "src/cli.ts")).toBe(
			`/usr/bin/bun ${join(process.cwd(), "src/cli.ts")}`,
		)
	})

	it("quotes tokens containing spaces", () => {
		expect(resolveProxyCommandTarget("/opt/My App/kimchictl")).toBe('"/opt/My App/kimchictl"')
		expect(resolveProxyCommandTarget("/usr/bin/node", "/opt/My App/cli.js")).toBe('/usr/bin/node "/opt/My App/cli.js"')
	})

	it("pins Windows compiled binaries by basename (backslash paths, .exe)", () => {
		expect(resolveProxyCommandTarget("C:\\Users\\lache\\AppData\\Local\\Programs\\kimchictl\\kimchictl.exe")).toBe(
			"C:\\Users\\lache\\AppData\\Local\\Programs\\kimchictl\\kimchictl.exe",
		)
		expect(resolveProxyCommandTarget("C:\\bin\\kimchictl-windows-x64.exe")).toBe("C:\\bin\\kimchictl-windows-x64.exe")
	})

	it("never points ssh at bun's virtual bunfs entry (B:\\~BUN on Windows)", () => {
		// The reported breakage: compiled Windows binary — execPath is the real
		// exe but argv[1] is the embedded virtual path, which the runtime branch
		// used to stitch into ProxyCommand as kimchictl's first argument.
		const exe = "C:\\Users\\lache\\AppData\\Local\\Programs\\kimchictl\\kimchictl.exe"
		expect(resolveProxyCommandTarget(exe, "B:\\~BUN\\root\\kimchictl-windows-x64.exe")).toBe(exe)
		// POSIX flavor of the same sentinel.
		expect(resolveProxyCommandTarget("/opt/kct", "/$bunfs/root/cli.js")).toBe("/opt/kct")
	})

	it("falls back to the bare command when only virtual paths are known", () => {
		expect(resolveProxyCommandTarget("B:\\~BUN\\root\\weird-name.exe", "B:\\~BUN\\root\\weird-name.exe")).toBe(
			"kimchictl",
		)
	})

	it("keeps runtime+entry under node.exe on Windows (quoted when spaced)", () => {
		expect(resolveProxyCommandTarget("C:\\Program Files\\nodejs\\node.exe", "C:\\app\\dist\\cli.js")).toBe(
			'"C:\\Program Files\\nodejs\\node.exe" C:\\app\\dist\\cli.js',
		)
	})
})

describe("resolveSshPaths", () => {
	it("defaults to ~/.config/kimchi/kimchictl, alongside the harness config tree", () => {
		const paths = resolveSshPaths({ HOME: "/home/tester" })

		expect(paths.home).toBe("/home/tester/.config/kimchi/kimchictl")
		expect(paths.sshConfig).toBe("/home/tester/.config/kimchi/kimchictl/ssh_config")
		expect(paths.knownHosts).toBe("/home/tester/.config/kimchi/kimchictl/known_hosts")
		expect(paths.userSshConfig).toBe("/home/tester/.ssh/config")
	})

	it("honors KIMCHICTL_HOME as an explicit override", () => {
		const paths = resolveSshPaths({ HOME: "/home/tester", KIMCHICTL_HOME: "/custom/state" })

		expect(paths.home).toBe("/custom/state")
		expect(paths.sshConfig).toBe("/custom/state/ssh_config")
	})
})
