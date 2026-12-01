import type { ResolvedCredential } from "../auth/resolve.js"
import type { ApiOptions } from "./types.js"

/** Build request options from the credential resolved once by a command. */
export function apiOptionsForCredential(
	credential: Pick<ResolvedCredential, "organizationId" | "region">,
	options: ApiOptions = {},
): ApiOptions {
	return {
		...options,
		organizationId: credential.organizationId,
		region: credential.region,
	}
}
