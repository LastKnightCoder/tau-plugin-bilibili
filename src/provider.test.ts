import { expect, it, vi } from "vitest";
import { av2bv, credentialsFromQr, isBilibiliUrl, parseVideoUrl } from "./api";
import {
  createBilibiliAudioInstance,
  createBilibiliInstance,
  readConfig,
  resolveBilibiliAudio,
  resolveBilibiliVideo,
} from "./provider";

const signal = () => new AbortController().signal;
const json = (data: unknown, code = 0) =>
  new Response(JSON.stringify({ code, message: code ? "错误" : "0", data }), {
    headers: { "content-type": "application/json" },
  });

const view = {
  bvid: "BV1xx411c7mD",
  cid: 100,
  title: "费曼学习法",
  pic: "https://i0.hdslb.com/cover.jpg",
  pages: [
    { cid: 100, page: 1, part: "引言" },
    { cid: 200, page: 2, part: "第二讲" },
  ],
};

function bilibiliFetch(play: Record<string, unknown> = {}) {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (init?.method === "HEAD") return new Response(null, { status: 200 });
    if (url.includes("/x/web-interface/view")) return json(view);
    if (url.includes("/x/player/wbi/playurl"))
      return json({
        accept_quality: [16, 32, 64, 80, 112],
        dash: {
          video: [
            { id: 112, baseUrl: "https://cdn.test/v112" },
            { id: 80, baseUrl: "https://cdn.test/v80", backupUrl: ["https://bak.test/v80"] },
          ],
          audio: [
            { id: 30216, baseUrl: "https://cdn.test/a-low" },
            { id: 30280, baseUrl: "https://cdn.test/a-high" },
          ],
        },
        ...play,
      });
    throw new Error(`unexpected ${url}`);
  });
}

it("识别视频页、短链与 av 号，不匹配其他网站", () => {
  expect(isBilibiliUrl("https://www.bilibili.com/video/BV1xx411c7mD")).toBe(true);
  expect(isBilibiliUrl("https://b23.tv/abc")).toBe(true);
  expect(isBilibiliUrl("https://www.youtube.com/watch?v=1")).toBe(false);
  expect(parseVideoUrl("https://www.bilibili.com/video/BV1xx411c7mD?p=2")).toEqual({
    bvid: "BV1xx411c7mD",
    page: 2,
  });
  expect(parseVideoUrl("https://www.bilibili.com/video/av170001")?.bvid).toBe(av2bv(170001));
});

it("解析分 P 标题与清晰度，未登录默认不超过 720P", async () => {
  const fetcher = bilibiliFetch();
  const result = await resolveBilibiliVideo(
    "https://www.bilibili.com/video/BV1xx411c7mD?p=2",
    readConfig({}),
    fetcher,
    signal()
  );
  expect(result.title).toBe("费曼学习法 - 第二讲");
  expect(result.variants.map(item => item.ref)).toContainEqual({
    bvid: "BV1xx411c7mD",
    cid: "200",
    quality: 80,
  });
  expect(result.variants[0]).toMatchObject({ label: "1080P+ 高码率", hint: "大会员" });
  expect(result.variants[result.defaultVariant].ref.quality).toBe(64);
  const headers = fetcher.mock.calls[0][1]?.headers as Record<string, string>;
  expect(headers.Cookie).toBeUndefined();

  const resolvedItem = await createBilibiliInstance({}, fetcher).resolveUrl!(
    "https://www.bilibili.com/video/BV1xx411c7mD?p=2",
    signal()
  );
  expect(resolvedItem).toMatchObject({
    title: "费曼学习法 - 第二讲",
    ref: { bvid: "BV1xx411c7mD", cid: "200", quality: 64 },
  });
});

it("登录凭据写入 Cookie，大会员默认最高清晰度", async () => {
  const fetcher = bilibiliFetch();
  const result = await resolveBilibiliVideo(
    "https://www.bilibili.com/video/BV1xx411c7mD",
    readConfig({ SESSDATA: "sess", bfe_id: "bfe", user: { name: "u", avatar: "", vipStatus: 1 } }),
    fetcher,
    signal()
  );
  expect(result.variants[result.defaultVariant].ref.quality).toBe(112);
  const headers = fetcher.mock.calls[0][1]?.headers as Record<string, string>;
  expect(headers.Cookie).toBe("SESSDATA=sess;bfe_id=bfe");
});

it("播放源为带 Referer 的音视频分离流，历史数据缺清晰度按 1080P", async () => {
  const fetcher = bilibiliFetch();
  const instance = createBilibiliInstance({}, fetcher);
  const legacyRef = { bvid: "BV1xx411c7mD", cid: "100" };
  expect(instance.cacheKey(legacyRef)).toBe("BV1xx411c7mD-100-80");
  const playback = await instance.getPlayback(legacyRef, signal());
  expect(playback).toMatchObject({
    kind: "split",
    video: { url: "https://cdn.test/v80", headers: { Referer: "https://www.bilibili.com/" } },
    audio: { url: "https://cdn.test/a-high" },
  });
  expect(String(fetcher.mock.calls[0][0])).toContain("qn=80");
  expect(() => instance.cacheKey({})).toThrow("重新添加");
});

it("首个视频流不可用时改用备用地址；没有可用流时明确报错", async () => {
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    if (init?.method === "HEAD")
      return new Response(null, { status: String(input).includes("bak.test") ? 200 : 403 });
    return bilibiliFetch()(input, init);
  });
  const playback = await createBilibiliInstance({}, fetcher).getPlayback(
    { bvid: "BV1xx411c7mD", cid: "100", quality: 80 },
    signal()
  );
  expect(playback).toMatchObject({ video: { url: "https://bak.test/v80" } });
  const empty = bilibiliFetch({ dash: { video: [], audio: [] } });
  await expect(
    createBilibiliInstance({}, empty).getPlayback({ bvid: "BV1", cid: "1" }, signal())
  ).rejects.toThrow("大会员");
});

it("扫码成功后从第一跳 Set-Cookie 取得凭据，不跟随跳转", async () => {
  const fetcher = vi.fn<typeof fetch>(async () => {
    const headers = new Headers();
    headers.append("set-cookie", "SESSDATA=abc; Path=/; HttpOnly");
    headers.append("set-cookie", "bfe_id=xyz; Path=/");
    return new Response(null, { status: 302, headers });
  });
  await expect(
    credentialsFromQr(fetcher, "https://passport.biligame.com/crossDomain?ticket=1")
  ).resolves.toEqual({ SESSDATA: "abc", bfe_id: "xyz" });
  expect(fetcher.mock.calls[0][1]).toMatchObject({ redirect: "manual" });
});

it("读取分 P 字幕，人工轨优先，转换为毫秒且不向字幕 CDN 发送 Cookie", async () => {
  const fetcher = vi.fn<typeof fetch>(async input => {
    if (String(input).includes("/x/player/wbi/v2"))
      return json({
        subtitle: {
          subtitles: [
            { lan: "ai-zh", subtitle_url: "//cdn.test/auto" },
            { lan: "zh-CN", subtitle_url: "//cdn.test/manual" },
          ],
        },
      });
    expect(String(input)).toBe("https://cdn.test/manual");
    return new Response(
      JSON.stringify({
        body: [
          { from: 0.125, to: 1.75, content: " 人工字幕 " },
          { from: 2, to: 1, content: "无效" },
          { from: 2, to: 3, content: " " },
        ],
      })
    );
  });
  const instance = createBilibiliInstance({ SESSDATA: "sess" }, fetcher);
  const scoped = signal();
  await expect(instance.getCaptions!({ bvid: "BV1", cid: "200" }, scoped)).resolves.toEqual({
    language: "zh-CN",
    segments: [{ text: "人工字幕", start: 125, end: 1750 }],
  });
  expect(String(fetcher.mock.calls[0][0])).toContain("cid=200");
  expect(fetcher.mock.calls[0][1]).toMatchObject({
    signal: scoped,
    headers: { Cookie: "SESSDATA=sess" },
  });
  expect(fetcher.mock.calls[1][1]?.headers).not.toHaveProperty("Cookie");
});

it("没有字幕或只有空字幕时返回 null，读取失败保留错误", async () => {
  const fetcher = vi.fn<typeof fetch>(async () => json({ subtitle: { subtitles: [] } }));
  await expect(
    createBilibiliInstance({}, fetcher).getCaptions!({ bvid: "BV1", cid: "1" }, signal())
  ).resolves.toBeNull();
  fetcher.mockResolvedValue(new Response(null, { status: 403 }));
  await expect(
    createBilibiliInstance({}, fetcher).getCaptions!({ bvid: "BV1", cid: "1" }, signal())
  ).rejects.toThrow("HTTP 403");
});

const playData = {
  accept_quality: [64],
  dash: {
    video: [{ id: 64, baseUrl: "https://cdn.test/v" }],
    audio: [{ id: 1, baseUrl: "a" }],
  },
};

it("合集里的多 P 视频按分 P 展开，粘贴的那一 P 标为当前项", async () => {
  const seasonView = {
    ...view,
    ugc_season: {
      title: "学习方法合集",
      sections: [
        {
          episodes: [
            {
              bvid: "BV1aa",
              title: "导言",
              arc: { pic: "c0", duration: 60 },
              pages: [],
            },
            {
              bvid: view.bvid,
              title: view.title,
              arc: { pic: view.pic },
              pages: view.pages,
            },
          ],
        },
      ],
    },
  };
  const fetcher = vi.fn<typeof fetch>(async input => {
    const url = String(input);
    return json(url.includes("/x/web-interface/view") ? seasonView : playData);
  });
  const result = await resolveBilibiliVideo(
    "https://www.bilibili.com/video/BV1xx411c7mD?p=2",
    readConfig({}),
    fetcher,
    signal()
  );
  expect(result.list?.title).toBe("学习方法合集");
  expect(result.list?.items.map(item => item.url)).toEqual([
    "https://www.bilibili.com/video/BV1aa",
    "https://www.bilibili.com/video/BV1xx411c7mD",
    "https://www.bilibili.com/video/BV1xx411c7mD?p=2",
  ]);
  expect(result.list?.items[2].title).toBe("费曼学习法 - 第二讲");
  expect(result.list?.current).toBe(2);
});

it("合集页链接翻页取全，第一项作为单个视频且不标当前项", async () => {
  const archive = (n: number) => ({
    bvid: `BV${n}`,
    title: `第 ${n} 集`,
    pic: "c",
    duration: 10,
  });
  const fetcher = vi.fn<typeof fetch>(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("seasons_archives_list")) {
      const page = Number(url.searchParams.get("page_num"));
      const archives =
        page === 1 ? Array.from({ length: 30 }, (_, i) => archive(i + 1)) : [archive(31)];
      return json({
        archives,
        meta: { name: "合集·整套课程" },
        page: { total: 31 },
      });
    }
    if (url.pathname.endsWith("/view"))
      return json({
        ...view,
        bvid: url.searchParams.get("bvid"),
        pages: [view.pages[0]],
      });
    return json(playData);
  });
  const result = await resolveBilibiliVideo(
    "https://space.bilibili.com/42/lists/7?type=season",
    readConfig({}),
    fetcher,
    signal()
  );
  expect(result.list?.title).toBe("整套课程");
  expect(result.list?.items).toHaveLength(31);
  expect(result.list?.current).toBeUndefined();
  expect(result.variants[0].ref.bvid).toBe("BV1");
});

it.each(["season", "series"])("%s 页缺少总数时继续翻页，并展开稿件的全部分 P", async kind => {
  const requested: number[] = [];
  const fetcher = vi.fn<typeof fetch>(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("seasons_archives_list") || url.pathname.endsWith("/archives")) {
      const page = Number(url.searchParams.get("page_num") ?? url.searchParams.get("pn"));
      requested.push(page);
      return json({
        meta: { name: "合集·课程" },
        archives: (page === 1 ? Array.from({ length: 30 }, (_, i) => i + 1) : [31]).map(index => ({
          bvid: `BV${index}`,
          title: `第 ${index} 集`,
        })),
      });
    }
    if (url.pathname.endsWith("/series")) return json({ meta: { name: "课程" } });
    if (url.pathname.endsWith("/view")) {
      const bvid = url.searchParams.get("bvid");
      return json({ ...view, bvid, pages: bvid === "BV1" ? view.pages : [view.pages[0]] });
    }
    if (url.pathname.endsWith("/playurl")) return json(playData);
    throw new Error(`unexpected ${url}`);
  });
  const result = await resolveBilibiliVideo(
    `https://space.bilibili.com/42/lists/7?type=${kind}`,
    readConfig({}),
    fetcher,
    signal()
  );
  expect(requested).toEqual([1, 2]);
  expect(result.list?.items.map(item => item.url)).toEqual([
    "https://www.bilibili.com/video/BV1",
    "https://www.bilibili.com/video/BV1?p=2",
    ...Array.from({ length: 30 }, (_, i) => `https://www.bilibili.com/video/BV${i + 2}`),
  ]);
  expect(result.list?.items[1].title).toBe("第 1 集 - 第二讲");
  expect(result.list?.current).toBeUndefined();
  expect(result.variants[result.defaultVariant ?? 0].ref.cid).toBe("100");
});

it("展开分 P 达到列表上限后停止请求后续稿件", async () => {
  const pages = Array.from({ length: 501 }, (_, index) => ({
    cid: index + 1,
    page: index + 1,
    part: `P${index + 1}`,
  }));
  const viewed: string[] = [];
  const fetcher = vi.fn<typeof fetch>(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("seasons_archives_list"))
      return json({
        archives: [
          { bvid: "BV1", title: "课程" },
          { bvid: "BV2", title: "后续" },
        ],
        page: { total: 2 },
      });
    if (url.pathname.endsWith("/view")) {
      viewed.push(url.searchParams.get("bvid") ?? "");
      return json({ ...view, bvid: "BV1", cid: 1, pages });
    }
    if (url.pathname.endsWith("/playurl")) return json(playData);
    throw new Error(`unexpected ${url}`);
  });
  const result = await resolveBilibiliVideo(
    "https://space.bilibili.com/42/lists/7",
    readConfig({}),
    fetcher,
    signal()
  );
  expect(viewed).toEqual(["BV1"]);
  expect(result.list?.items.map(item => item.url)).toEqual(
    Array.from(
      { length: 500 },
      (_, index) => `https://www.bilibili.com/video/BV1${index ? `?p=${index + 1}` : ""}`
    )
  );
  expect(result.list?.current).toBeUndefined();
});

it.each(["pages", "season"])(
  "%s 当前视频超出截断范围时保留单个解析，不伪装成列表页",
  async kind => {
    const pages = Array.from({ length: 501 }, (_, index) => ({
      cid: index + 1,
      page: index + 1,
      part: `P${index + 1}`,
    }));
    const data =
      kind === "pages"
        ? { ...view, pages }
        : {
            ...view,
            bvid: "BV501",
            pages: [view.pages[0]],
            ugc_season: {
              title: "课程",
              sections: [
                {
                  episodes: Array.from({ length: 501 }, (_, i) => ({
                    bvid: `BV${i + 1}`,
                    title: `第 ${i + 1} 集`,
                  })),
                },
              ],
            },
          };
    const fetcher = vi.fn<typeof fetch>(async input =>
      json(String(input).includes("/view?") ? data : playData)
    );
    const url =
      kind === "pages"
        ? `https://www.bilibili.com/video/${view.bvid}?p=501`
        : "https://www.bilibili.com/video/BV501";
    const result = await resolveBilibiliVideo(url, readConfig({}), fetcher, signal());
    expect(result.list).toBeUndefined();
    expect(result.variants[result.defaultVariant ?? 0].ref).toMatchObject({
      bvid: data.bvid,
      cid: kind === "pages" ? "501" : "100",
    });
  }
);

it("音频提供方解析时不请求清晰度接口，播放返回最高档音频流、Referer 与过期时间并支持平台字幕", async () => {
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (init?.method === "HEAD") return new Response(null, { status: 200 });
    if (url.includes("/x/web-interface/view")) return json(view);
    if (url.includes("/x/player/wbi/playurl"))
      return json({
        accept_quality: [80],
        dash: {
          video: [{ id: 80, baseUrl: "https://cdn.test/v80" }],
          audio: [
            { id: 30216, baseUrl: "https://cdn.test/a-low.m4s?deadline=1700000000" },
            { id: 30280, baseUrl: "https://cdn.test/a-high.m4s?deadline=1800000000" },
          ],
        },
      });
    if (url.includes("/x/player/wbi/v2"))
      return json({
        subtitle: { subtitles: [{ lan: "zh-CN", subtitle_url: "//cdn.test/sub" }] },
      });
    if (url === "https://cdn.test/sub")
      return new Response(JSON.stringify({ body: [{ from: 1, to: 2, content: "字幕内容" }] }));
    throw new Error(`unexpected ${url}`);
  });

  const audio = createBilibiliAudioInstance({ SESSDATA: "sess" }, fetcher);
  expect(audio.matches?.("https://www.bilibili.com/video/BV1xx411c7mD?p=2")).toBe(true);
  const resolved = await resolveBilibiliAudio(
    "https://www.bilibili.com/video/BV1xx411c7mD?p=2",
    readConfig({ SESSDATA: "sess" }),
    fetcher,
    signal()
  );
  expect(resolved).toMatchObject({
    title: "费曼学习法 - 第二讲",
    ref: { bvid: "BV1xx411c7mD", cid: "200" },
  });
  expect(fetcher.mock.calls.some(call => String(call[0]).includes("playurl"))).toBe(false);

  const playback = await audio.getPlayback(resolved.ref, signal());
  expect(playback).toEqual({
    url: "https://cdn.test/a-high.m4s?deadline=1800000000",
    headers: expect.objectContaining({ Referer: "https://www.bilibili.com/" }),
    mimeType: "audio/mp4",
    expiresAt: 1_800_000_000_000,
  });

  await expect(audio.getCaptions(resolved.ref, signal())).resolves.toEqual({
    language: "zh-CN",
    segments: [{ text: "字幕内容", start: 1000, end: 2000 }],
  });

  const empty = bilibiliFetch({ dash: { video: [], audio: [] } });
  await expect(
    createBilibiliAudioInstance({}, empty).getPlayback({ bvid: "BV1", cid: "1" }, signal())
  ).rejects.toThrow("音频流不可用");
});

it("单文件失败后只切换同画质完整双轨，刷新不跳回首选，单独转录不取画面", async () => {
  const base = {
    bandwidth: 123000,
    SegmentBase: { Initialization: "0-99", indexRange: "100-149" },
  };
  const fetcher = vi.fn<typeof fetch>(async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/view")) return json({ ...view, rights: { download: 1 } });
    if (path === "/x/player/playurl")
      return json({
        quality: 64,
        format: "mp4720",
        timelength: 50000,
        durl: [{ url: "https://cdn.test/both.mp4", length: 50000 }],
      });
    return json({
      timelength: 50000,
      dash: {
        video: [
          { ...base, id: 80, codecs: "avc1.4d4028", baseUrl: "https://cdn.test/other" },
          {
            ...base,
            id: 64,
            codecs: "avc1.4d401f",
            baseUrl: "https://cdn.test/video?deadline=123",
          },
        ],
        audio: [
          {
            id: 30281,
            bandwidth: 300000,
            codecs: "mp4a.40.2",
            baseUrl: "https://cdn.test/unindexed",
          },
          {
            ...base,
            id: 30280,
            codecs: "mp4a.40.2",
            baseUrl: "https://cdn.test/audio?deadline=120",
          },
        ],
      },
    });
  });
  const instance = createBilibiliInstance({}, fetcher);
  const ref = { bvid: view.bvid, cid: 100, quality: 64 };
  const opts = { dashCodecs: ["avc1"] };
  const qualities = await instance.getQualities(ref, signal(), opts);
  expect(qualities.map(item => item.ref.quality)).toEqual([80, 64]);
  const first = await instance.getPlayback(ref, signal(), opts);
  if (first.kind !== "stream" || !first.candidate) throw Error("missing progressive candidate");
  expect(first.stream.url).toBe("https://cdn.test/both.mp4");
  const next = await instance.getPlayback(ref, signal(), { ...opts, failed: [first.candidate] });
  if (next.kind !== "dash") throw Error("missing DASH candidate");
  expect(next.video.url).toBe("https://cdn.test/video?deadline=123");
  expect(next.audio.indexRange).toBe("100-149");
  await expect(
    instance.getDownload(ref, signal(), {
      ...opts,
      failed: [first.candidate],
      refresh: next.candidate,
    })
  ).resolves.toMatchObject({
    kind: "split",
    video: { url: next.video.url },
    audio: { url: next.audio.url },
  });
  expect(next.expiresAt).toBe(120000);
  expect(next.duration).toBe(50);
  expect(
    (await instance.getPlayback(ref, signal(), { ...opts, refresh: next.candidate })).kind
  ).toBe("dash");
  await expect(
    instance.getPlayback(ref, signal(), { ...opts, purpose: "audio" })
  ).resolves.toMatchObject({ kind: "stream", stream: { url: "https://cdn.test/unindexed" } });
  await expect(instance.getPlayback({ ...ref, quality: 112 }, signal(), opts)).rejects.toThrow();
  await expect(
    instance.getPlayback(ref, signal(), { dashCodecs: [], failed: [first.candidate] })
  ).rejects.toThrow();
});

it("转录期间出现更高码率音轨时仍在原轨换线和续签，耗尽后停止", async () => {
  const audio = {
    id: 30280,
    bandwidth: 160000,
    codecs: "mp4a.40.2",
    baseUrl: "https://cdn.test/main",
    backupUrl: ["https://backup.test/audio?deadline=120"],
  };
  const tracks = [audio];
  const instance = createBilibiliInstance(
    {},
    bilibiliFetch({ timelength: 50000, dash: { audio: tracks, video: [] } })
  );
  const ref = { bvid: view.bvid, cid: 100, quality: 64 };
  const get = (failed: string[], refresh?: string) =>
    instance.getPlayback(ref, signal(), { purpose: "audio", dashCodecs: [], failed, refresh });
  const main = await get([]);
  if (main.kind !== "stream" || !main.candidate) throw Error("missing primary audio candidate");
  expect(main.stream.url).toBe(audio.baseUrl);
  tracks.unshift({
    id: 30281,
    bandwidth: 300000,
    codecs: "mp4a.40.2",
    baseUrl: "https://cdn.test/other",
    backupUrl: ["https://backup.test/other"],
  });
  const backup = await get([main.candidate]);
  if (backup.kind !== "stream" || !backup.candidate) throw Error("missing backup audio candidate");
  expect(backup).toMatchObject({ stream: { url: audio.backupUrl[0] }, expiresAt: 120000 });
  audio.backupUrl = ["https://backup.test/audio?deadline=180"];
  await expect(get([], backup.candidate)).resolves.toMatchObject({
    candidate: backup.candidate,
    stream: { url: audio.backupUrl[0] },
    expiresAt: 180000,
  });
  await expect(get([main.candidate, backup.candidate])).rejects.toThrow();
});

it("多段或试看地址不会充当整片，禁止离线时不交付下载地址", async () => {
  const instance = createBilibiliInstance({}, async input => {
    if (String(input).includes("/view")) return json({ ...view, rights: { download: 0 } });
    return json({
      quality: 64,
      format: "mp4",
      timelength: 30000,
      durl: [{ url: "https://cdn.test/1" }, { url: "https://cdn.test/2" }],
    });
  });
  const ref = { bvid: view.bvid, cid: 100, quality: 64 };
  await expect(instance.getPlayback(ref, signal(), { dashCodecs: [] })).rejects.toThrow();
  await expect(instance.getDownload(ref, signal())).rejects.toThrow();
});
