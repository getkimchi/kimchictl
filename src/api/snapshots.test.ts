import { describe, expect, it } from "vitest"
import { jsonResponse, stubFetch } from "../test-support.js"
import { listWorkspaceSnapshots } from "./snapshots.js"

const BASE = "https://api.example.test"
const WORKSPACE_ID = "11111111-2222-3333-4444-555555555555"

function snapshot(id: string, status: string) {
	return {
		id,
		workspaceId: WORKSPACE_ID,
		status,
		createTime: "2026-01-02T00:00:00Z",
		snapshotTime: "2026-01-02T00:01:00Z",
		...(status === "STATUS_FAILED" ? { failureReason: "CSI timeout" } : {}),
	}
}

describe("listWorkspaceSnapshots", () => {
	it("follows cursors and maps every backup status in response order", async () => {
		const urls: string[] = []
		const headers: Headers[] = []
		const fetch = stubFetch(async (url, init) => {
			urls.push(url)
			headers.push(new Headers(init?.headers))
			const cursor = new URL(url).searchParams.get("page.cursor")
			if (cursor === "next") {
				return jsonResponse({
					items: [snapshot("snap-3", "STATUS_FAILED"), snapshot("snap-4", "STATUS_UNSPECIFIED")],
					totalCount: 4,
				})
			}
			return jsonResponse({
				items: [snapshot("snap-1", "STATUS_READY"), snapshot("snap-2", "STATUS_CREATING")],
				totalCount: 4,
				nextPageCursor: "next",
			})
		})

		const backups = await listWorkspaceSnapshots("key-1", WORKSPACE_ID, {
			endpoint: BASE,
			orgId: "org-1",
			fetch,
		})

		expect(backups.map((backup) => [backup.id, backup.status])).toEqual([
			["snap-1", "ready"],
			["snap-2", "creating"],
			["snap-3", "failed"],
			["snap-4", "unspecified"],
		])
		expect(backups[0]?.createdAt?.toISOString()).toBe("2026-01-02T00:00:00.000Z")
		expect(backups[0]?.snapshotAt?.toISOString()).toBe("2026-01-02T00:01:00.000Z")
		expect(backups[2]?.failureReason).toBe("CSI timeout")
		expect(urls).toHaveLength(2)
		expect(new URL(urls[0] ?? "").pathname).toBe(
			"/ai-optimizer/v1beta/organizations/org-1/workspaces/" + WORKSPACE_ID + "/snapshots",
		)
		expect(new URL(urls[0] ?? "").searchParams.get("page.limit")).toBe("200")
		expect(new URL(urls[1] ?? "").searchParams.get("page.cursor")).toBe("next")
		expect(headers[0]?.get("Authorization")).toBe("Bearer key-1")
		expect(headers[0]?.get("X-CastAi-Organization-Id")).toBe("org-1")
	})

	it("treats only a first-page 404 as no available backups", async () => {
		const first = await listWorkspaceSnapshots("key-1", WORKSPACE_ID, {
			endpoint: BASE,
			orgId: "org-1",
			fetch: stubFetch(async () => jsonResponse({ message: "not deployed" }, 404)),
		})
		expect(first).toEqual([])

		const fetch = stubFetch(async (url) => {
			if (new URL(url).searchParams.get("page.cursor") === "next") {
				return jsonResponse({ message: "gone" }, 404)
			}
			return jsonResponse({ items: [snapshot("snap-1", "STATUS_READY")], nextPageCursor: "next" })
		})
		await expect(
			listWorkspaceSnapshots("key-1", WORKSPACE_ID, { endpoint: BASE, orgId: "org-1", fetch }),
		).rejects.toThrow("Workspace not found or endpoint not available")
	})

	it("rejects malformed items and non-404 failures", async () => {
		await expect(
			listWorkspaceSnapshots("key-1", WORKSPACE_ID, {
				endpoint: BASE,
				orgId: "org-1",
				fetch: stubFetch(async () => jsonResponse({ totalCount: 0 })),
			}),
		).rejects.toThrow("Missing items array")

		await expect(
			listWorkspaceSnapshots("key-1", WORKSPACE_ID, {
				endpoint: BASE,
				orgId: "org-1",
				fetch: stubFetch(async () => jsonResponse({ items: [{ status: "STATUS_READY" }] })),
			}),
		).rejects.toThrow("Missing workspace snapshot id")

		await expect(
			listWorkspaceSnapshots("key-1", WORKSPACE_ID, {
				endpoint: BASE,
				orgId: "org-1",
				fetch: stubFetch(async () => jsonResponse({ message: "boom" }, 500)),
			}),
		).rejects.toThrow("HTTP 500")
	})

	it("rejects a repeated cursor instead of looping or truncating results", async () => {
		const fetch = stubFetch(async () =>
			jsonResponse({ items: [snapshot("snap-1", "STATUS_READY")], nextPageCursor: "same" }),
		)

		await expect(
			listWorkspaceSnapshots("key-1", WORKSPACE_ID, { endpoint: BASE, orgId: "org-1", fetch }),
		).rejects.toThrow("Repeated nextPageCursor")
	})

	it("rejects distinct cursors that exceed the page hard cap", async () => {
		let requests = 0
		const fetch = stubFetch(async () => {
			requests += 1
			return jsonResponse({
				items: [snapshot(`snap-${requests}`, "STATUS_READY")],
				nextPageCursor: `cursor-${requests}`,
			})
		})

		await expect(
			listWorkspaceSnapshots("key-1", WORKSPACE_ID, { endpoint: BASE, orgId: "org-1", fetch }),
		).rejects.toThrow("Workspace snapshot pagination exceeded 10 pages")
		expect(requests).toBe(10)
	})
})
