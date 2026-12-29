import type { Logger } from "../config/logger.js";

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface StaticTurnConfig {
  urls?: string[];
  username?: string;
  credential?: string;
}

export interface CloudflareTurnConfig {
  tokenId?: string;
  apiToken?: string;
}

const DEFAULT_STUN: IceServerConfig[] = [
  { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
];

const CACHE_TTL_MS = 10 * 60 * 1000;
const ERROR_BACKOFF_MS = 9 * 60 * 1000;

export function createIceService(
  turnCredentialsUrl: string | undefined,
  logger: Logger,
  staticTurn?: StaticTurnConfig,
  cloudflareTurn?: CloudflareTurnConfig
) {
  const staticServers: IceServerConfig[] =
    staticTurn?.urls?.length && staticTurn.username && staticTurn.credential
      ? [
          {
            urls: staticTurn.urls,
            username: staticTurn.username,
            credential: staticTurn.credential,
          },
        ]
      : [];

  const hasCloudflare = Boolean(cloudflareTurn?.tokenId && cloudflareTurn?.apiToken);

  let cache: { at: number; servers: IceServerConfig[] } = {
    at: 0,
    servers: [...DEFAULT_STUN, ...staticServers],
  };

  async function fetchCloudflareTurn(): Promise<IceServerConfig[]> {
    const { tokenId, apiToken } = cloudflareTurn!;
    const response = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${tokenId}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ttl: 86400 }),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!response.ok) {
      throw new Error(`Cloudflare TURN API answered with status ${response.status}`);
    }
    const data = (await response.json()) as { iceServers?: IceServerConfig | IceServerConfig[] };
    if (Array.isArray(data.iceServers)) return data.iceServers;
    return data.iceServers ? [data.iceServers] : [];
  }

  async function fetchMeteredTurn(): Promise<IceServerConfig[]> {
    const response = await fetch(turnCredentialsUrl!, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) {
      throw new Error(`TURN API answered with status ${response.status}`);
    }
    const turn: unknown = await response.json();
    return Array.isArray(turn) ? (turn as IceServerConfig[]) : [];
  }

  return {
    async getIceServers(): Promise<IceServerConfig[]> {
      if (!hasCloudflare && !turnCredentialsUrl) {
        return [...DEFAULT_STUN, ...staticServers];
      }

      if (Date.now() - cache.at < CACHE_TTL_MS) {
        return cache.servers;
      }

      try {
        const extra = hasCloudflare ? await fetchCloudflareTurn() : await fetchMeteredTurn();
        cache = {
          at: Date.now(),
          servers: [...DEFAULT_STUN, ...staticServers, ...extra],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error("ice", "Failed to fetch TURN credentials", { error: message });
        cache = {
          at: Date.now() - ERROR_BACKOFF_MS,
          servers: [...DEFAULT_STUN, ...staticServers],
        };
      }

      return cache.servers;
    },
  };
}
