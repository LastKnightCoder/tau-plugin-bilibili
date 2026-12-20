/** Bilibili Web 接口：视频信息、清晰度、播放地址与扫码登录。网络请求一律经插件 fetch。 */
import type { VideoCaptions } from "@tau/plugins";

export interface VideoListItem {
  title: string;
  cover?: string;
  duration?: number;
  url: string;
}

export interface VideoList {
  title: string;
  label: string;
  items: readonly VideoListItem[];
  current?: number;
}

export interface Credentials {
  SESSDATA?: string;
  bfe_id?: string;
}

export interface UserInfo {
  name: string;
  avatar: string;
  isLogin: boolean;
  vipStatus: number;
}

export interface VideoInfo {
  bvid: string;
  cid: string;
  title: string;
  cover: string;
  acceptQuality: number[];
  list?: VideoList;
}

export interface AudioInfo {
  bvid: string;
  cid: string;
  title: string;
  cover: string;
  list?: VideoList;
}

export interface PlayUrl {
  video: string;
  audio: string;
}

export interface AudioPlayUrl {
  url: string;
  expiresAt?: number;
}

export const API = "https://api.bilibili.com";
const WEB = "https://www.bilibili.com";
export const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
/** 视频流 CDN 校验 Referer，下载时必须携带。 */
export const STREAM_HEADERS = { Referer: `${WEB}/`, "User-Agent": USER_AGENT };

export const QUALITY_LABELS: Record<number, string> = {
  6: "240P 极速",
  16: "360P 流畅",
  32: "480P 清晰",
  64: "720P 高清",
  74: "720P60 高帧率",
  80: "1080P 高清",
  100: "智能修复",
  112: "1080P+ 高码率",
  116: "1080P60 高帧率",
  120: "4K 超清",
  125: "HDR 真彩色",
  126: "杜比视界",
  127: "8K 超高清",
};

export type Fetch = typeof globalThis.fetch;

export function createHeaders(credentials?: Credentials): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": USER_AGENT,
    Referer: `${WEB}/`,
    Origin: WEB,
  };
  if (credentials?.SESSDATA) {
    headers.Cookie = `SESSDATA=${credentials.SESSDATA}${
      credentials.bfe_id ? `;bfe_id=${credentials.bfe_id}` : ""
    }`;
  }
  return headers;
}

interface ApiResponse<T> {
  code: number;
  message: string;
  data: T;
}

export async function getJson<T>(
  fetcher: Fetch,
  url: string,
  credentials: Credentials | undefined,
  signal?: AbortSignal
): Promise<T> {
  const response = await fetcher(url, { headers: createHeaders(credentials), signal });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Bilibili 请求失败：HTTP ${response.status}`);
  }
  const data = (await response.json()) as ApiResponse<T>;
  if (data.code !== 0) throw new Error(data.message || `Bilibili 接口错误：${data.code}`);
  return data.data;
}

export function isBilibiliUrl(url: string): boolean {
  return /^https?:\/\/(?:([\w-]+\.)?bilibili\.com|b23\.tv)\/.+/i.test(url);
}

const TABLE = "fZodR9XQDSUm21yCkr6zBqiveYah8bt4xsWpHnJE7jL5VG3guMTKNPAwcF";

export function av2bv(aid: number): string {
  const bytes = ["B", "V", "1", "", "", "", "", "", "", "", "", ""];
  let index = (BigInt(aid) ^ 23442827791579n) & 2251799813685247n;
  for (let i = 0; i < 6; i++) {
    bytes[11 - i] = TABLE[Number(index % 58n)];
    index = index / 58n;
  }
  [bytes[3], bytes[9]] = [bytes[9], bytes[3]];
  [bytes[4], bytes[7]] = [bytes[7], bytes[4]];
  return bytes.join("");
}

/** 从视频页地址解析 BV 号与分 P；av 号转换为 BV 号。 */
export function parseVideoUrl(url: string): { bvid: string; page: number } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const page = Number.parseInt(parsed.searchParams.get("p") || "1", 10) || 1;
  const bv = parsed.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/);
  if (bv) return { bvid: bv[1], page };
  const av = parsed.pathname.match(/\/video\/av(\d+)/i);
  if (av) return { bvid: av2bv(Number(av[1])), page };
  return null;
}

/** b23.tv 短链等非视频页地址：跟随跳转，或从页面中找到视频页地址。 */
async function resolveVideoPage(
  fetcher: Fetch,
  url: string,
  credentials: Credentials | undefined,
  signal?: AbortSignal
): Promise<string> {
  if (parseVideoUrl(url)) return url;
  const response = await fetcher(url, { headers: createHeaders(credentials), signal });
  if (parseVideoUrl(response.url)) {
    await response.body?.cancel();
    return response.url;
  }
  const html = (await response.text()).replace(/\\u002F/g, "/").replace(/\\\//g, "/");
  const match = html.match(/(?:https?:)?\/\/www\.bilibili\.com\/video\/(?:BV[0-9A-Za-z]+|av\d+)/i);
  if (match) return match[0].startsWith("//") ? `https:${match[0]}` : match[0];
  throw new Error("无法从链接中找到 Bilibili 视频，请粘贴视频页链接或 b23.tv 短链");
}

interface ViewPage {
  cid: number;
  page: number;
  part: string;
  duration?: number;
}

interface SeasonEpisode {
  bvid: string;
  title: string;
  arc?: { pic?: string; duration?: number };
  pages?: ViewPage[];
}

export interface ViewData {
  rights?: { download?: number };
  bvid: string;
  cid: number;
  title: string;
  pic: string;
  pages: ViewPage[];
  ugc_season?: { title: string; sections?: { episodes?: SeasonEpisode[] }[] };
}

interface SpaceArchive {
  bvid: string;
  title: string;
  pic?: string;
  duration?: number;
}

/** 宿主列表上限，取满即停止翻页。 */
const LIST_LIMIT = 500;
const PAGE_SIZE = 30;

const videoUrl = (bvid: string, page = 1) => `${WEB}/video/${bvid}${page > 1 ? `?p=${page}` : ""}`;

function limited(list: VideoList): VideoList | undefined {
  const items = list.items.slice(0, LIST_LIMIT);
  if (list.current !== undefined && list.current >= items.length) return undefined;
  return { ...list, items };
}

function episodeItems(episode: SeasonEpisode): VideoListItem[] {
  const pages = episode.pages ?? [];
  if (pages.length > 1)
    return pages.map(part => ({
      title: part.part ? `${episode.title} - ${part.part}` : episode.title,
      cover: episode.arc?.pic,
      duration: part.duration,
      url: videoUrl(episode.bvid, part.page),
    }));
  return [
    {
      title: episode.title,
      cover: episode.arc?.pic,
      duration: episode.arc?.duration,
      url: videoUrl(episode.bvid),
    },
  ];
}

/** 合集里的多 P 视频按分 P 展开，标题沿用单个解析的「视频名 - 分 P 名」。 */
function seasonList(view: ViewData, page: number): VideoList | undefined {
  const season = view.ugc_season;
  const episodes = season?.sections?.flatMap(section => section.episodes ?? []) ?? [];
  if (!season || !episodes.length) return undefined;
  const items = episodes.flatMap(episodeItems);
  const current = items.findIndex(item => item.url === videoUrl(view.bvid, page));
  return { title: season.title, label: "合集", items, ...(current >= 0 ? { current } : {}) };
}

function pagesList(view: ViewData, page: number): VideoList | undefined {
  if (view.pages.length < 2) return undefined;
  return {
    title: view.title,
    label: "分 P",
    items: view.pages.map(part => ({
      title: part.part || `P${part.page}`,
      cover: view.pic,
      duration: part.duration,
      url: videoUrl(view.bvid, part.page),
    })),
    current: Math.max(
      0,
      view.pages.findIndex(part => part.page === page)
    ),
  };
}

/** 个人空间的合集 / 系列页：space.bilibili.com/<mid>/lists/<sid>?type=season|series 及旧版 channel 地址。 */
export function parseSpaceListUrl(
  url: string
): { mid: string; id: string; kind: "season" | "series" } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.hostname !== "space.bilibili.com") return null;
  const lists = parsed.pathname.match(/^\/(\d+)\/lists\/(\d+)/);
  if (lists)
    return {
      mid: lists[1],
      id: lists[2],
      kind: parsed.searchParams.get("type") === "series" ? "series" : "season",
    };
  const channel = parsed.pathname.match(/^\/(\d+)\/channel\/(collectiondetail|seriesdetail)/);
  const sid = parsed.searchParams.get("sid");
  if (channel && sid)
    return {
      mid: channel[1],
      id: sid,
      kind: channel[2] === "seriesdetail" ? "series" : "season",
    };
  return null;
}

async function getSpaceList(
  fetcher: Fetch,
  target: { mid: string; id: string; kind: "season" | "series" },
  credentials?: Credentials,
  signal?: AbortSignal
): Promise<{ list: VideoList; first: ViewData }> {
  const items: VideoListItem[] = [];
  const episodes = new Map<string, SeasonEpisode>();
  let first: ViewData | undefined;
  let archiveCount = 0;
  let title = "";
  for (let page = 1; items.length < LIST_LIMIT; page++) {
    const url =
      target.kind === "season"
        ? `${API}/x/polymer/web-space/seasons_archives_list?mid=${target.mid}&season_id=${target.id}&page_num=${page}&page_size=${PAGE_SIZE}`
        : `${API}/x/series/archives?mid=${target.mid}&series_id=${target.id}&pn=${page}&ps=${PAGE_SIZE}`;
    const data = await getJson<{
      archives?: SpaceArchive[];
      meta?: { name?: string };
      page?: { total?: number };
    }>(fetcher, url, credentials, signal);
    if (target.kind === "season") {
      // 合集页接口的名称带「合集·」前缀，视频页里的同一合集没有；界面已用 label 标明种类
      title ||= (data.meta?.name ?? "").replace(/^合集[·・]\s*/, "");
    }
    const archives = data.archives ?? [];
    for (const archive of archives) {
      let episode = episodes.get(archive.bvid);
      if (!first || !episode?.pages?.length) {
        const view = await getJson<ViewData>(
          fetcher,
          `${API}/x/web-interface/view?bvid=${archive.bvid}`,
          credentials,
          signal
        );
        first ??= view;
        for (const section of view.ugc_season?.sections ?? []) {
          for (const entry of section.episodes ?? []) episodes.set(entry.bvid, entry);
        }
        episode = { bvid: view.bvid, title: view.title, arc: { pic: view.pic }, pages: view.pages };
        episodes.set(archive.bvid, episode);
      }
      const expanded = episodeItems({
        ...episode,
        title: archive.title,
        arc: { pic: archive.pic ?? episode.arc?.pic, duration: archive.duration },
      });
      items.push(...expanded.slice(0, LIST_LIMIT - items.length));
      if (items.length >= LIST_LIMIT) break;
    }
    archiveCount += archives.length;
    const total = data.page?.total;
    const hasTotal = typeof total === "number" && Number.isFinite(total) && total >= 0;
    if (!archives.length || (hasTotal ? archiveCount >= total : archives.length < PAGE_SIZE)) break;
  }
  if (target.kind === "series") {
    const meta = await getJson<{ meta?: { name?: string } }>(
      fetcher,
      `${API}/x/series/series?series_id=${target.id}`,
      credentials,
      signal
    ).catch(error => {
      if (signal?.aborted) throw error;
      console.warn("Bilibili 系列名称读取失败", error);
      return null;
    });
    title = meta?.meta?.name ?? "";
  }
  if (!first) throw new Error("这个列表里没有可添加的视频");
  return {
    first,
    list: {
      title: title || "Bilibili 视频列表",
      label: target.kind === "series" ? "系列" : "合集",
      items,
    },
  };
}

export interface DashTrack {
  id: number;
  baseUrl: string;
  backupUrl?: string[];
  base_url?: string;
  backup_url?: string[];
  codecs?: string;
  bandwidth?: number;
  SegmentBase?: { Initialization: string; indexRange: string };
  segment_base?: { initialization: string; index_range: string };
}
export interface PlayData {
  quality?: number;
  format?: string;
  timelength?: number;
  is_preview?: number;
  is_drm?: boolean;
  need_pay?: boolean;
  durl?: { url: string; backup_url?: string[]; length?: number }[];

  accept_quality: number[];
  dash?: {
    duration?: number;
    video: DashTrack[];
    audio: DashTrack[] | null;
  };
}

export const playUrl = (bvid: string, cid: string, quality: number) =>
  `${API}/x/player/wbi/playurl?cid=${cid}&bvid=${bvid}&qn=${quality}&type=&otype=json&fourk=1&fnver=0&fnval=80`;

async function getMediaMeta(
  fetcher: Fetch,
  url: string,
  credentials?: Credentials,
  signal?: AbortSignal
): Promise<AudioInfo> {
  // 合集 / 系列页没有「当前视频」：取第一项作为单个视频，列表不带 current
  const space = parseSpaceListUrl(url);
  let view: ViewData;
  let page = 1;
  let list: VideoList | undefined;
  if (space) {
    const resolved = await getSpaceList(fetcher, space, credentials, signal);
    view = resolved.first;
    list = resolved.list;
  } else {
    const parsed = parseVideoUrl(await resolveVideoPage(fetcher, url, credentials, signal));
    if (!parsed) throw new Error("无法解析 Bilibili 视频链接");
    view = await getJson<ViewData>(
      fetcher,
      `${API}/x/web-interface/view?bvid=${parsed.bvid}`,
      credentials,
      signal
    );
    page = parsed.page;
    const candidate = seasonList(view, page) ?? pagesList(view, page);
    if (candidate?.current !== undefined) list = limited(candidate);
  }
  const part = view.pages.find(part => part.page === page);
  const cid = String(part?.cid ?? view.cid);
  return {
    bvid: view.bvid,
    cid,
    title: part && page > 1 && part.part ? `${view.title} - ${part.part}` : view.title,
    cover: view.pic,
    ...(list ? { list } : {}),
  };
}

export async function getAudioInfo(
  fetcher: Fetch,
  url: string,
  credentials?: Credentials,
  signal?: AbortSignal
): Promise<AudioInfo> {
  return getMediaMeta(fetcher, url, credentials, signal);
}

export async function getVideoInfo(
  fetcher: Fetch,
  url: string,
  credentials?: Credentials,
  signal?: AbortSignal
): Promise<VideoInfo> {
  const meta = await getMediaMeta(fetcher, url, credentials, signal);
  const quality = await getJson<PlayData>(
    fetcher,
    playUrl(meta.bvid, meta.cid, 127),
    credentials,
    signal
  );
  return {
    ...meta,
    acceptQuality: quality.accept_quality ?? [],
  };
}

async function firstAvailable(
  fetcher: Fetch,
  urls: string[],
  signal?: AbortSignal
): Promise<string | undefined> {
  for (const url of urls) {
    try {
      const response = await fetcher(url, { method: "HEAD", headers: STREAM_HEADERS, signal });
      if (response.ok) return url;
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
  return undefined;
}

const candidates = (streams: { baseUrl: string; backupUrl?: string[] }[]) =>
  streams.flatMap(stream => [stream.baseUrl, ...(stream.backupUrl ?? [])]);

export function expiresAtFromUrl(url: string): number | undefined {
  try {
    const deadline = Number(new URL(url).searchParams.get("deadline"));
    return Number.isFinite(deadline) && deadline > 0 ? deadline * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** DASH 播放地址：音频取最高档，视频优先匹配所选清晰度，均探测可用后选取。 */
export async function getPlayUrl(
  fetcher: Fetch,
  bvid: string,
  cid: string,
  quality: number,
  credentials?: Credentials,
  signal?: AbortSignal
): Promise<PlayUrl> {
  const data = await getJson<PlayData>(fetcher, playUrl(bvid, cid, quality), credentials, signal);
  const video = data.dash?.video ?? [];
  const audio = [...(data.dash?.audio ?? [])].sort((a, b) => b.id - a.id);
  if (!video.length || !audio.length)
    throw new Error("视频流不可用，可能需要大会员权限或视频已失效");
  const matching = video.filter(stream => stream.id === quality);
  return {
    video:
      (await firstAvailable(fetcher, candidates(matching.length ? matching : video), signal)) ??
      video[0].baseUrl,
    audio: (await firstAvailable(fetcher, candidates(audio), signal)) ?? audio[0].baseUrl,
  };
}

/** 纯音频 DASH 播放地址：取最高档可用音频轨，并从链接参数提取过期时间。 */
export async function getAudioPlayUrl(
  fetcher: Fetch,
  bvid: string,
  cid: string,
  credentials?: Credentials,
  signal?: AbortSignal
): Promise<AudioPlayUrl> {
  const data = await getJson<PlayData>(fetcher, playUrl(bvid, cid, 80), credentials, signal);
  const audio = [...(data.dash?.audio ?? [])].sort((a, b) => b.id - a.id);
  if (!audio.length) throw new Error("音频流不可用，可能需要大会员权限或视频已失效");
  const url = (await firstAvailable(fetcher, candidates(audio), signal)) ?? audio[0].baseUrl;
  const expiresAt = expiresAtFromUrl(url);
  return {
    url,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

export async function getCaptions(
  fetcher: Fetch,
  bvid: string,
  cid: string,
  credentials: Credentials,
  signal: AbortSignal
): Promise<VideoCaptions | null> {
  const params = new URLSearchParams({ bvid, cid });
  const data = await getJson<{
    subtitle?: { subtitles?: { lan: string; subtitle_url: string }[] };
  }>(fetcher, `${API}/x/player/wbi/v2?${params}`, credentials, signal);
  const tracks = (data.subtitle?.subtitles ?? [])
    .filter(
      track =>
        typeof track.lan === "string" &&
        typeof track.subtitle_url === "string" &&
        track.subtitle_url
    )
    .sort((a, b) => {
      const rank = (language: string) =>
        (language.startsWith("ai-") ? 2 : 0) + (language.includes("zh") ? 0 : 1);
      return rank(a.lan) - rank(b.lan);
    });
  for (const track of tracks) {
    const url = new URL(track.subtitle_url, WEB);
    if (url.protocol !== "https:") continue;
    const response = await fetcher(url.href, { headers: STREAM_HEADERS, signal });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Bilibili 字幕读取失败：HTTP ${response.status}`);
    }
    const body = ((await response.json()) as { body?: unknown }).body;
    if (!Array.isArray(body)) continue;
    const segments = body
      .flatMap(line => {
        if (
          !line ||
          typeof line.content !== "string" ||
          !Number.isFinite(line.from) ||
          !Number.isFinite(line.to) ||
          line.from < 0 ||
          line.to <= line.from
        )
          return [];
        const text = line.content.trim();
        return text
          ? [{ text, start: Math.round(line.from * 1000), end: Math.round(line.to * 1000) }]
          : [];
      })
      .filter(segment => segment.end > segment.start)
      .sort((a, b) => a.start - b.start);
    signal.throwIfAborted();
    if (segments.length) return { language: track.lan.replace(/^ai-/, ""), segments };
  }
  return null;
}

export async function checkLogin(fetcher: Fetch, credentials: Credentials): Promise<UserInfo> {
  type Nav = { isLogin: boolean; uname?: string; face?: string; vipStatus?: number };
  const data = await getJson<Nav>(fetcher, `${API}/x/web-interface/nav`, credentials).catch(
    (error): Nav => {
      // 未登录时 nav 接口返回非 0 code
      if (credentials.SESSDATA) throw error;
      return { isLogin: false };
    }
  );
  return {
    name: data.uname ?? "",
    avatar: data.face ?? "",
    isLogin: data.isLogin,
    vipStatus: data.vipStatus ?? 0,
  };
}

export const QR_STATUS = {
  SUCCESS: 0,
  EXPIRED: 86038,
  NOT_CONFIRMED: 86090,
  NOT_SCANNED: 86101,
} as const;

export async function getQrCode(fetcher: Fetch): Promise<{ key: string; url: string }> {
  const data = await getJson<{ qrcode_key: string; url: string }>(
    fetcher,
    "https://passport.bilibili.com/x/passport-login/web/qrcode/generate",
    undefined
  );
  return { key: data.qrcode_key, url: data.url };
}

export async function pollQrCode(
  fetcher: Fetch,
  key: string
): Promise<{ code: number; message: string; url?: string }> {
  const data = await getJson<{ code: number; message: string; url?: string }>(
    fetcher,
    `https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(key)}&source=main-fe-header&web_location=333.1007`,
    undefined
  );
  return data;
}

function readCookies(values: string[]): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const value of values) {
    const [pair] = value.split(";");
    const index = pair.indexOf("=");
    if (index > 0) cookies[pair.slice(0, index).trim()] = pair.slice(index + 1).trim();
  }
  return cookies;
}

/** 扫码成功后的跨域票据：凭据在第一跳 302 的 Set-Cookie 中下发，不能跟随跳转。 */
export async function credentialsFromQr(fetcher: Fetch, url: string): Promise<Credentials> {
  const params = new URL(url).searchParams;
  if (params.get("SESSDATA"))
    return { SESSDATA: params.get("SESSDATA") ?? "", bfe_id: params.get("bfe_id") ?? "" };
  const response = await fetcher(url, {
    headers: { "User-Agent": USER_AGENT, Referer: "https://passport.bilibili.com/" },
    redirect: "manual",
  });
  const cookies = readCookies(response.headers.getSetCookie());
  await response.body?.cancel();
  if (!cookies.SESSDATA) throw new Error("未能获取登录凭据，请重新扫码");
  return { SESSDATA: cookies.SESSDATA, bfe_id: cookies.bfe_id ?? "" };
}
