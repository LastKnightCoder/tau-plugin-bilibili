import type { VideoDashTrack, VideoPlaybackOptions } from "@tau/plugins";
import {
  API,
  getJson,
  playUrl,
  expiresAtFromUrl,
  STREAM_HEADERS,
  type Fetch,
  type Credentials,
  type PlayData,
  type DashTrack,
  type ViewData,
} from "./api";

interface Target {
  bvid: string;
  cid: string;
  quality: number;
}
const media = (url: string) => ({ url, headers: STREAM_HEADERS });
const urls = (track: DashTrack) =>
  [track.baseUrl || track.base_url, ...(track.backupUrl ?? track.backup_url ?? [])].filter(
    (s): s is string => !!s && /^https?:\/\//.test(s)
  );

function validRange(value?: string): value is string {
  if (!value || !/^\d{1,12}-\d{1,12}$/.test(value)) return false;
  const [start, end] = value.split("-").map(Number);
  return start <= end && end - start < 8 * 1024 * 1024;
}

function representation(track: DashTrack, url: string): VideoDashTrack | null {
  const initialization = track.SegmentBase?.Initialization ?? track.segment_base?.initialization;
  const indexRange = track.SegmentBase?.indexRange ?? track.segment_base?.index_range;
  if (
    !track.codecs ||
    !/^[a-zA-Z0-9.\-]{1,96}$/.test(track.codecs) ||
    !track.bandwidth ||
    !Number.isSafeInteger(track.bandwidth) ||
    track.bandwidth < 1 ||
    !validRange(initialization) ||
    !validRange(indexRange)
  )
    return null;
  return {
    ...media(url),
    codecs: track.codecs,
    bandwidth: track.bandwidth,
    initialization,
    indexRange,
  };
}

function selectAudio(tracks: readonly DashTrack[] | null, options?: VideoPlaybackOptions) {
  const audioOnly = options?.purpose === "audio";
  // 续签时可用档位可能变化，换线只使用原音轨的地址。
  const previous = audioOnly
    ? (options.refresh ?? options.failed?.find(key => key.startsWith("audio-")))
    : undefined;
  return (tracks ?? [])
    .filter(track => {
      if (previous && !previous.startsWith(`audio-${track.id}-`)) return false;
      const [url] = urls(track);
      return track.codecs?.startsWith("mp4a.") && url && (audioOnly || representation(track, url));
    })
    .sort((a, b) => (b.bandwidth ?? 0) - (a.bandwidth ?? 0))[0];
}

function available(data: PlayData) {
  return !data.is_drm && !data.is_preview && !data.need_pay;
}

async function progressiveFile(
  fetcher: Fetch,
  { bvid, cid, quality }: Target,
  config: Credentials,
  signal: AbortSignal,
  full: (duration?: number) => boolean
) {
  const query = new URLSearchParams({
    bvid,
    cid,
    qn: String(quality),
    fnval: "0",
    fnver: "0",
    fourk: "1",
    voice_balance: "0",
    platform: "html5",
    high_quality: "1",
  });
  const progressive = await getJson<PlayData>(
    fetcher,
    `${API}/x/player/playurl?${query}`,
    config,
    signal
  ).catch(() => {
    signal.throwIfAborted();
    return null;
  });
  if (
    progressive &&
    available(progressive) &&
    progressive.quality &&
    progressive.format?.includes("mp4") &&
    progressive.durl?.length === 1
  ) {
    const part = progressive.durl[0];
    if (full(part.length ?? progressive.timelength)) {
      if (/^https?:\/\//.test(part.url)) return { quality: progressive.quality, part };
    }
  }
}

async function videoPart(
  fetcher: Fetch,
  { bvid, cid }: Target,
  config: Credentials,
  signal: AbortSignal
) {
  const view = await getJson<ViewData>(
    fetcher,
    `${API}/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`,
    config,
    signal
  );
  const part = view.pages.find(p => String(p.cid) === cid);
  if (!part) throw new Error("找不到所选分 P，请重新选择视频");
  const canDownload = view.rights?.download === 1;

  const full = (ms?: number) =>
    !!ms && ms > 0 && (!part.duration || ms >= part.duration * 1000 - 2000);
  return { canDownload, full };
}

/** 平台的 accept_quality 包括账号无权播放的档位，只使用实际返回的完整媒体。 */
export async function availableQualities(
  fetcher: Fetch,
  target: Target,
  config: Credentials,
  signal: AbortSignal,
  options: VideoPlaybackOptions
) {
  const { bvid, cid } = target;
  const { full } = await videoPart(fetcher, target, config, signal);
  const [file, data] = await Promise.all([
    progressiveFile(fetcher, { ...target, quality: 127 }, config, signal, full),
    options.dashCodecs.length
      ? getJson<PlayData>(fetcher, playUrl(bvid, cid, 127), config, signal).catch(() => {
          signal.throwIfAborted();
          return null;
        })
      : null,
  ]);
  signal.throwIfAborted();
  const found = new Set<number>();
  if (file) found.add(file.quality);
  const dash = data?.dash;
  if (
    data &&
    available(data) &&
    dash &&
    full(data.timelength ?? (dash.duration ?? 0) * 1000) &&
    selectAudio(dash.audio)
  ) {
    for (const track of dash.video) {
      const [url] = urls(track);
      if (
        url &&
        representation(track, url) &&
        options.dashCodecs.includes(track.codecs?.split(".")[0] ?? "")
      )
        found.add(track.id);
    }
  }
  return [...found].sort((a, b) => b - a);
}

export async function selectPlayback(
  fetcher: Fetch,
  target: Target,
  config: Credentials,
  signal: AbortSignal,
  options: VideoPlaybackOptions
) {
  const { bvid, cid, quality } = target;
  const accepts = (key: string) =>
    options.refresh ? key === options.refresh : !options.failed?.includes(key);
  const { canDownload, full } = await videoPart(fetcher, target, config, signal);
  if (options.purpose === "download" && !canDownload) throw new Error("该视频不允许离线缓存");
  if (options.purpose !== "audio" && (!options.refresh || options.refresh.startsWith("mp4-"))) {
    const progressive = await progressiveFile(fetcher, target, config, signal, full);
    if (progressive?.quality === quality) {
      const { part } = progressive;
      const links = [part.url, ...(part.backup_url ?? [])];
      for (const [index, url] of links.entries()) {
        const candidate = "mp4-" + index;
        if (!accepts(candidate) || !/^https?:\/\//.test(url)) continue;
        return {
          kind: "stream" as const,
          candidate,
          canDownload,
          stream: media(url),
          mimeType: "video/mp4",
          expiresAt: expiresAtFromUrl(url),
        };
      }
    }
  }
  const data = await getJson<PlayData>(fetcher, playUrl(bvid, cid, quality), config, signal);
  const dash = data.dash;
  const duration = data.timelength ?? (dash?.duration ?? 0) * 1000;
  if (!available(data) || !dash || !full(duration))
    throw new Error("未获取到完整视频，请检查账号权限");
  const audio = selectAudio(dash.audio, options);
  if (!audio) throw new Error("无法获取可用音轨");
  const audioUrls = urls(audio);
  if (options.purpose === "audio") {
    for (const [index, url] of [...new Set(audioUrls)].entries()) {
      const candidate = `audio-${audio.id}-${index}`;
      if (!accepts(candidate)) continue;
      return {
        kind: "stream" as const,
        candidate,
        stream: media(url),
        mimeType: "audio/mp4",
        expiresAt: expiresAtFromUrl(url),
      };
    }
    throw new Error("无法获取可用音轨");
  }
  const codecs = options.dashCodecs;
  const rank = (v: DashTrack) => codecs.indexOf(v.codecs?.split(".")[0] ?? "");
  for (const track of dash.video
    .filter(v => v.id === quality && rank(v) >= 0)
    .sort((a, b) => rank(a) - rank(b))) {
    const videoUrls = urls(track);
    for (
      let index = 0;
      index < Math.max(videoUrls.length, audioUrls.length) && videoUrls.length;
      index++
    ) {
      const candidate = `dash-${track.codecs}-${audio.id}-${index}`;
      if (!accepts(candidate)) continue;
      const video = representation(track, videoUrls[index % videoUrls.length]);
      const sound = representation(audio, audioUrls[index % audioUrls.length]);
      if (!video || !sound) continue;
      const expiry = [expiresAtFromUrl(video.url), expiresAtFromUrl(sound.url)].filter(
        (value): value is number => !!value
      );
      return {
        kind: "dash" as const,
        video,
        audio: sound,
        duration: duration / 1000,
        canDownload,
        candidate,
        expiresAt: expiry.length ? Math.min(...expiry) : undefined,
      };
    }
  }
  throw new Error("所选清晰度无法播放，请登录或重新选择清晰度");
}
