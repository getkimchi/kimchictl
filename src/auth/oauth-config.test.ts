import { describe, expect, it } from "vitest"
import { oauthConfigForRegion } from "./oauth-config.js"

describe("oauthConfigForRegion audience", () => {
	it("uses the registered web app audience for each region", () => {
		expect(oauthConfigForRegion("us", {}).audience).toBe("https://app.kimchi.dev")
		expect(oauthConfigForRegion("eu", {}).audience).toBe("https://app.eu.kimchi.dev")
	})

	it("prefers KIMCHI_OAUTH_AUDIENCE for either region", () => {
		for (const region of ["us", "eu"] as const) {
			const env = { KIMCHI_OAUTH_AUDIENCE: "https://llm.kimchi.dev" }
			expect(oauthConfigForRegion(region, env).audience).toBe("https://llm.kimchi.dev")
		}
	})

	it("treats a blank audience override as unset", () => {
		expect(oauthConfigForRegion("us", { KIMCHI_OAUTH_AUDIENCE: "" }).audience).toBe("https://app.kimchi.dev")
		expect(oauthConfigForRegion("eu", { KIMCHI_OAUTH_AUDIENCE: "   " }).audience).toBe("https://app.eu.kimchi.dev")
	})
})
