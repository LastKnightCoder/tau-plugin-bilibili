import { availableQualities, selectPlayback } from "./playback";
import type {
  AudioInstance,
  AudioRef,
  JsonValue,
  SelectedAudioItem,
  SelectedVideoItem,
  VideoInstance,
  VideoPlaybackOptions,
  VideoRef,
} from "@tau/plugins";
import {
  QUALITY_LABELS,
  STREAM_HEADERS,
  getAudioInfo,
  getAudioPlayUrl,
  getPlayUrl,
  getCaptions,
  getVideoInfo,
  isBilibiliUrl,
  type Credentials,
  type Fetch,
  type VideoList,
} from "./api";

export interface BilibiliConfig extends Credentials {
  user?: { name: string; avatar: string; vipStatus: number };
}

export interface BilibiliVariant {
  label: string;
  hint?: string;
  ref: VideoRef;
}

export interface BilibiliResolved {
  title: string;
  cover?: string;
  variants: readonly BilibiliVariant[];
  defaultVariant: number;
  list?: VideoList;
}

export interface BilibiliAudioResolved {
  title: string;
  cover?: string;
  ref: AudioRef;
  list?: VideoList;
}

export type BilibiliAudioInstance = AudioInstance & Required<Pick<AudioInstance, "getCaptions">>;

/** 历史数据未记录清晰度时按 1080P 处理。 */
const DEFAULT_QUALITY = 80;

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

export function readConfig(value: JsonValue): BilibiliConfig {
  const record =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const user = record.user as BilibiliConfig["user"] | undefined;
  return {
    SESSDATA: text(record.SESSDATA),
    bfe_id: text(record.bfe_id),
    ...(user && typeof user === "object"
      ? {
          user: {
            name: text(user.name),
            avatar: text(user.avatar),
            vipStatus: typeof user.vipStatus === "number" ? user.vipStatus : 0,
          },
        }
      : {}),
  };
}

function readRef(ref: VideoRef) {
  const bvid = text(ref.bvid);
  const cid = typeof ref.cid === "number" ? String(ref.cid) : text(ref.cid);
  if (!bvid || !cid) throw new Error("缺少 Bilibili 视频信息，请重新添加视频");
  const quality = typeof ref.quality === "number" ? ref.quality : DEFAULT_QUALITY;
  return { bvid, cid, quality };
}

function readAudioRef(ref: AudioRef) {
  const bvid = text(ref.bvid);
  const cid = typeof ref.cid === "number" ? String(ref.cid) : text(ref.cid);
  if (!bvid || !cid) throw new Error("缺少 Bilibili 音频信息，请重新添加音频");
  return { bvid, cid };
}

/** 未登录最高 720P、登录最高 1080P，大会员取最高档。 */
function defaultQuality(qualities: number[], config: BilibiliConfig): number {
  if (config.SESSDATA && config.user?.vipStatus) return qualities[0];
  const limit = config.SESSDATA ? 80 : 64;
  return qualities.find(quality => quality <= limit) ?? qualities[qualities.length - 1];
}

const qualityHint = (quality: number) =>
  quality >= 100 ? "大会员" : quality >= 74 ? "需登录" : undefined;

export async function resolveBilibiliVideo(
  url: string,
  config: BilibiliConfig,
  fetcher: Fetch,
  signal: AbortSignal
): Promise<BilibiliResolved> {
  const info = await getVideoInfo(fetcher, url, config, signal);
  const qualities = [...new Set(info.acceptQuality)].sort((a, b) => b - a);
  if (!qualities.length) throw new Error("未找到可用的清晰度");
  const variants: BilibiliVariant[] = qualities.map(quality => ({
    label: QUALITY_LABELS[quality] ?? `清晰度 ${quality}`,
    hint: qualityHint(quality),
    ref: { bvid: info.bvid, cid: info.cid, quality },
  }));
  const defaultIndex = Math.max(0, qualities.indexOf(defaultQuality(qualities, config)));
  return {
    title: info.title,
    ...(info.cover ? { cover: info.cover } : {}),
    variants,
    defaultVariant: defaultIndex,
    ...(info.list ? { list: info.list } : {}),
  };
}

export async function resolveBilibiliAudio(
  url: string,
  config: BilibiliConfig,
  fetcher: Fetch,
  signal: AbortSignal
): Promise<BilibiliAudioResolved> {
  const info = await getAudioInfo(fetcher, url, config, signal);
  return {
    title: info.title,
    ...(info.cover ? { cover: info.cover } : {}),
    ref: { bvid: info.bvid, cid: info.cid },
    ...(info.list ? { list: info.list } : {}),
  };
}

export function createBilibiliInstance(value: JsonValue, fetcher: Fetch) {
  const config = readConfig(value);
  return {
    matches: isBilibiliUrl,
    async resolveUrl(url, signal): Promise<SelectedVideoItem> {
      const resolved = await resolveBilibiliVideo(url, config, fetcher, signal);
      const chosen = resolved.variants[resolved.defaultVariant] ?? resolved.variants[0];
      return {
        title: resolved.title,
        ...(resolved.cover ? { cover: resolved.cover } : {}),
        url,
        ref: chosen.ref,
      };
    },
    cacheKey(ref) {
      const { bvid, cid, quality } = readRef(ref);
      return `${bvid}-${cid}-${quality}`;
    },
    async getPlayback(ref, signal, options?: VideoPlaybackOptions) {
      const target = readRef(ref);
      if (options) return selectPlayback(fetcher, target, config, signal, options);
      const { bvid, cid, quality } = target;
      const urls = await getPlayUrl(fetcher, bvid, cid, quality, config, signal);
      return {
        kind: "split",
        video: { url: urls.video, headers: STREAM_HEADERS },
        audio: { url: urls.audio, headers: STREAM_HEADERS },
      };
    },
    async getQualities(ref, signal, options) {
      const target = readRef(ref);
      const qualities = await availableQualities(fetcher, target, config, signal, options);
      return qualities.map(quality => ({
        label: QUALITY_LABELS[quality]?.split(" ")[0] ?? String(quality),
        ref: { ...target, quality },
        current: target.quality === quality,
      }));
    },
    async getDownload(ref, signal, options?: VideoPlaybackOptions) {
      const result = await selectPlayback(fetcher, readRef(ref), config, signal, {
        dashCodecs: ["avc1", "hvc1", "hev1", "av01"],
        ...options,
        purpose: "download",
      });
      return result.kind === "dash"
        ? { kind: "split" as const, video: result.video, audio: result.audio }
        : { kind: "file" as const, stream: result.stream };
    },
    getCaptions(ref, signal) {
      const { bvid, cid } = readRef(ref);
      return getCaptions(fetcher, bvid, cid, config, signal);
    },
  } satisfies VideoInstance;
}

export function createBilibiliAudioInstance(
  value: JsonValue,
  fetcher: Fetch
): BilibiliAudioInstance {
  const config = readConfig(value);
  return {
    matches: isBilibiliUrl,
    async resolveUrl(url, signal): Promise<SelectedAudioItem> {
      const resolved = await resolveBilibiliAudio(url, config, fetcher, signal);
      return {
        title: resolved.title,
        ...(resolved.cover ? { cover: resolved.cover } : {}),
        url,
        ref: resolved.ref,
      };
    },
    async getPlayback(ref, signal) {
      const { bvid, cid } = readAudioRef(ref);
      const audio = await getAudioPlayUrl(fetcher, bvid, cid, config, signal);
      return {
        url: audio.url,
        headers: STREAM_HEADERS,
        mimeType: "audio/mp4",
        ...(audio.expiresAt !== undefined ? { expiresAt: audio.expiresAt } : {}),
      };
    },
    getCaptions(ref, signal) {
      const { bvid, cid } = readAudioRef(ref);
      return getCaptions(fetcher, bvid, cid, config, signal);
    },
  };
}
