import type { ResolvedVanityUrl, SteamFriendsList, SteamPlayerSummaries, SteamPlayerSummary, SteamUGCFile } from "$types/apis";
import type { PlayerSummary } from "$types/lobby";
import { id3ToId64, id64ToId3 } from "$shared/steamid";
import Settings from "$src/settings/settings";
import Log from "$src/log";
import HistoryDatabase from "$src/history/database";
import { flags, friendCheckInterval } from "$src/consts";
import Values from "$src/settings/values";
import type { PastPlayer } from "$types/data";
import Server from "./server";
import { Message, Recieves, type FriendsResult } from "$types/messages";
import { getCurrentUserId } from "$src/util";
import { BatchRequester } from "./batchRequester";
import GameMonitor from "$src/game/monitor";
import { steamVanityUrl } from "$shared/consts";

interface GetSummaryOptions {
	forceQuery?: boolean;
	deprioritize?: boolean;
	onFail?: () => void;
	updateDatabase?: boolean;
}

export default class SteamApi {
	static apiBase = "https://api.steampowered.com/"
	static summaryRequester: BatchRequester<SteamPlayerSummary>;

	static init() {
		this.summaryRequester = new BatchRequester<SteamPlayerSummary>({
			name: "Steam API",
			batchSize: 100,
			getUrl: (ids) => this.getRequestUrl("ISteamUser/GetPlayerSummaries/v2", { steamids: ids.join(",") }),
			handleResponse: (data: SteamPlayerSummaries, batch) => {
				for(const summary of data.response.players) {
					const waiting = batch.find((s) => s.id === summary.steamid);
					if(waiting) waiting.res(summary);
				}
			}
		});

		Server.on(Recieves.GetFriends, async (id3, { reply }) => {
			const friends = await this.getPlayerFriends(id3);
			reply(friends);
		});

		Server.onRelay("resolve-ugc", async ({ id }) => {
			Log.info("Resolving UGC file", id);
			return this.query<SteamUGCFile>("ISteamRemoteStorage/GetUGCFileDetails/v1", { appid: 440, ugcid: id })
				.catch(() => null);
		});

		Server.onConnect("userfriends", (respond) => {
			respond(Message.UserFriendIds, Values.get("friendIds") ?? []);
		});

		Settings.on("steamApiKey", this.tryGetUserFriends.bind(this));
		Settings.on("steamPath", this.tryGetUserFriends.bind(this));
		this.tryGetUserFriends();
	}

	static getRequestUrl(path: string, params: Record<string, any> = {}) {
		const key = Settings.get("steamApiKey");
		if(!key) return null;
		
		const searchParams = new URLSearchParams({
			key,
			...params
		});
		
		return `${this.apiBase}${path}/?${searchParams.toString()}`;
	}

	static query<T>(path: string, params: Record<string, any> = {}) {
		return new Promise<T>((res, rej) => {
			const url = this.getRequestUrl(path, params);
			if(!url) return rej("No steam api key");

			fetch(url).then((resp) => {
				if(resp.status !== 200) return rej(resp.status);
				return resp.json().then((val) => res(val as T), rej);
			}, rej)
		});
	}

	static processSteamSummary(id3: string, steamSummary: SteamPlayerSummary): PlayerSummary {
		const playerData = HistoryDatabase.getPlayerData(id3);
		const avatars = playerData?.avatars ? playerData.avatars : [];

		if(playerData) {
			if(!avatars.includes(steamSummary.avatarhash)) avatars.push(steamSummary.avatarhash);
			if(playerData.avatarHash && !avatars.includes(playerData.avatarHash)) {
				avatars.push(playerData.avatarHash);
			}
		}

		return {
			avatarHash: steamSummary.avatarhash,
			avatars,
			createdTimestamp: steamSummary.timecreated,
			name: steamSummary.personaname
		}
	}

	// The steam api allegedly has a ratelimit of 100k/day but it seems like steam will randomly
	// decide to shadowban you and just make 90% of your requests return 429s
	// It is unclear what triggers this or whether it ever goes away
	static getSummary(id3: string, callback: (summary: PlayerSummary) => void, options: GetSummaryOptions = {}) {
		const id64 = id3ToId64(id3);

		// Check if we have the summary stored
		const playerData = HistoryDatabase.getPlayerData(id3);
		const avatars = playerData?.avatars ? playerData.avatars : [];

		if(playerData) {
			if(playerData.avatarHash && !avatars.includes(playerData.avatarHash)) {
				avatars.push(playerData.avatarHash);
			}
		}

		const shouldQuery = !flags.noSteamApi && Settings.get("steamApiKey");
		const onSummary = (steamSummary: SteamPlayerSummary) => {
			const summary = this.processSteamSummary(id3, steamSummary);
			if(options.updateDatabase !== false) HistoryDatabase.setPlayerSummary(id3, summary);
			callback(summary);
		}

		if(!options.forceQuery && playerData?.avatarHash && playerData.createdTimestamp) {
			callback({
				avatarHash: playerData.avatarHash,
				avatars,
				createdTimestamp: playerData.createdTimestamp,
				name: playerData.lastName
			});

			if(shouldQuery) {
				// If the query isn't priority don't start a second batch of summaries
				if(options.deprioritize && this.summaryRequester.batchFull) return;

				// This query will probably happen on its own, but just in case it doesn't
				this.summaryRequester.request(id64, 30000).then(onSummary, () => options.onFail?.());
			}
		} else if(shouldQuery) {
			if(options.deprioritize && this.summaryRequester.batchFull) return;
	
			// Let summaries accumilate if there's multiple in the same event loop
			this.summaryRequester.request(id64, 0).then(onSummary, () => options.onFail?.());
		}
	}

	static getUserSummary(id3: string, callback: (summary: PlayerSummary) => void) {
		const existingSummary = Values.get("userSummary");
		if(existingSummary) callback(existingSummary);
		if(!Settings.get("steamApiKey") || flags.noSteamApi) return;

		const id64 = id3ToId64(id3);
		const onSummary = (steamSummary: SteamPlayerSummary) => {
			const summary = this.processSteamSummary(id3, steamSummary);
			Values.set("userSummary", summary);
			callback(summary);
		}

		const delay = existingSummary ? 30000 : 0;
		this.summaryRequester.request(id64, delay).then(onSummary);
	}

	static async tryGetUserFriends() {
		if(!Settings.get("steamApiKey") || flags.noSteamApi) return;

		const lastCheck = Values.get("lastFriendFetch") ?? 0;
		const elapsed = Date.now() - lastCheck;
		if(elapsed < friendCheckInterval) return;

		const userId = await getCurrentUserId();
		if(!userId) return;

		try {
			const friendIds = await this.getFriendIds(userId);
			if(!friendIds) return;

			Values.set("friendIds", friendIds);
			Server.send("userfriends", Message.UserFriendIds, friendIds);
		} catch(e) {
			if(e !== 401) Log.error("Failed to fetch user friends list");
			return;
		}
	}

	static async getFriendIds(id3: string) {
		if(!Settings.get("steamApiKey") || flags.noSteamApi) return null;

		const id64 = id3ToId64(id3);
		const res = await this.query<SteamFriendsList>("ISteamUser/GetFriendList/v1", { steamid: id64 });
		return res.friendslist.friends.map(f => id64ToId3(f.steamid));
	}

	// This is only called when the user actively clicks on a profile so we don't really care about the ratelimit
	static async getPlayerFriends(id3: string): Promise<FriendsResult> {
		try {
			const friendIds = await this.getFriendIds(id3);
			if(!friendIds) return { status: "error" };

			const ingameFriends = friendIds.filter(id => GameMonitor.playerIds.has(id));
			const otherFriends = friendIds.filter(id => !GameMonitor.playerIds.has(id));

			const friends: PastPlayer[] = [];
			for(const id of ingameFriends) {
				const playerdata = HistoryDatabase.getPlayerData(id);
				if(playerdata) friends.push(playerdata);
			}

			for(const id of otherFriends) {
				const playerdata = HistoryDatabase.getPlayerData(id);
				if(playerdata) friends.push(playerdata);
			}

			// Request missing avatars with low priority
			for(const friend of friends) {
				if(friend.avatarHash) continue;

				const id = friend.id;
				SteamApi.getSummary(id, (summary) => {
					Server.send("pastplayer", Message.PastPlayerUpdate, {
						id, ...summary
					});
				}, { deprioritize: true });
			}
	
			return { status: "success", friends };
		} catch(e) {
			// Private profile, expected
			if(e === 401) return { status: "private" };

			Log.error(`Failed to fetch friends for ${id3}`, e);
			return { status: "error" };
		}
	}

	static lastVanityLookup: string | null = null;
	static lastVanityPromise: Promise<string | null>;
	static async resolveVanityUrl(url: string) {
		const slug = url.slice(steamVanityUrl.length).split("/", 1)[0]!;
		if(slug === this.lastVanityLookup) return this.lastVanityPromise;

		const promise = this.runResolveVanityUrl(slug);
		this.lastVanityLookup = slug;
		this.lastVanityPromise = promise;
		return promise;
	}

	static async runResolveVanityUrl(url: string) {
		try {
			const res = await this.query<ResolvedVanityUrl>("ISteamUser/ResolveVanityURL/v1", { vanityurl: url });
			if(!res.response.steamid) {
				Log.info("Vanity url", url, "doesn't exist", res.response.message);
				return null;
			}

			const id3 = id64ToId3(res.response.steamid);

			this.lastVanityLookup = url;
			return id3;
		} catch(e) {
			Log.error("Failed to resolve vanity url", url, e);
			return null;
		}
	}
}