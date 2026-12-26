/** App access token cache: one token shared by every DingTalk host, refreshed on demand. */
import * as log from "../log.js";
import { DINGTALK_API, describeDingTalkHttpError, http } from "./api.js";

export class AccessTokenProvider {
	private accessToken: string | null = null;
	private tokenExpiry = 0;
	private tokenRefreshPromise: Promise<string | null> | null = null;

	constructor(private credentials: { clientId: string; clientSecret: string }) {}

	async get(): Promise<string | null> {
		if (this.accessToken && Date.now() / 1000 < this.tokenExpiry) {
			return this.accessToken;
		}

		// Coalesce concurrent refresh requests into a single HTTP call
		if (!this.tokenRefreshPromise) {
			this.tokenRefreshPromise = this.refresh().finally(() => {
				this.tokenRefreshPromise = null;
			});
		}
		return this.tokenRefreshPromise;
	}

	private async refresh(): Promise<string | null> {
		try {
			const resp = await http.post(
				`${DINGTALK_API}/v1.0/oauth2/accessToken`,
				{
					appKey: this.credentials.clientId,
					appSecret: this.credentials.clientSecret,
				},
				{
					headers: { "Content-Type": "application/json" },
				},
			);

			const data = resp.data as { accessToken?: string; expireIn?: number };
			this.accessToken = data.accessToken || null;
			this.tokenExpiry = Date.now() / 1000 + (data.expireIn || 7200) - 60;
			return this.accessToken;
		} catch (err) {
			const info = describeDingTalkHttpError(err);
			if (info.status !== undefined) {
				log.logWarn("dingtalk.token.failed", "Access token request failed", {
					reason: "DingTalk rejected token request",
					fields: { status: info.status },
				});
			} else {
				log.logWarn("dingtalk.token.failed", "Access token request failed", {
					reason: "DingTalk token endpoint unavailable",
				});
			}
			return null;
		}
	}
}
