import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AI_SOURCES, aiSourceParams, fetchAiReferrals } from "./umami";

describe("aiSourceParams", () => {
  it("matches the referrer OR utm_source exactly, so a visit with both counts once", () => {
    const p = aiSourceParams(AI_SOURCES["chatgpt-ui"]!);
    expect(p.get("referrer")).toBe("re.^(chatgpt\\.com|chat\\.openai\\.com)$");
    expect(p.get("utmSource")).toBe("re.^(chatgpt\\.com)$");
    expect(p.get("match")).toBe("any");
  });

  it("uses the referrer alone for assistants without a UTM marker", () => {
    const p = aiSourceParams(AI_SOURCES["perplexity-api"]!);
    expect(p.get("referrer")).toBe("re.^(perplexity\\.ai)$");
    expect(p.has("utmSource")).toBe(false);
    expect(p.has("match")).toBe(false);
  });
});

describe("fetchAiReferrals", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    process.env.UMAMI_URL = "https://umami.example/";
    process.env.UMAMI_API_TOKEN = "token";
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    delete process.env.UMAMI_URL;
    delete process.env.UMAMI_API_TOKEN;
    fetchMock.mockReset();
    vi.unstubAllGlobals();
  });

  const reply = (body: unknown, ok = true) => ({ ok, json: async () => body });

  it("asks the stats endpoint once per assistant and keeps the ones with visitors", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const q = new URL(url).searchParams;
      if (q.get("utmSource")?.includes("chatgpt")) return reply({ visitors: 46 });
      if (q.get("referrer")?.includes("gemini")) return reply({ visitors: { value: 1, prev: 0 } });
      return reply({ visitors: 0 });
    });

    expect(await fetchAiReferrals("site-1")).toEqual({ "chatgpt-ui": 46, "gemini-ui": 1 });
    expect(fetchMock).toHaveBeenCalledTimes(Object.keys(AI_SOURCES).length);

    const url = new URL(fetchMock.mock.calls[0]![0]);
    expect(url.pathname).toBe("/api/websites/site-1/stats");
    expect(Number(url.searchParams.get("endAt")) - Number(url.searchParams.get("startAt"))).toBe(90 * 86_400_000);
  });

  it("drops the whole reading when one request fails, so the other shares are not skewed", async () => {
    fetchMock.mockResolvedValueOnce(reply({ visitors: 46 })).mockResolvedValueOnce(reply({}, false));

    expect(await fetchAiReferrals("site-1")).toEqual({});
  });

  it("drops the whole reading when a request times out instead of failing the caller", async () => {
    fetchMock.mockResolvedValue(reply({ visitors: 46 }));
    fetchMock.mockRejectedValueOnce(new DOMException("The operation was aborted.", "TimeoutError"));

    expect(await fetchAiReferrals("site-1")).toEqual({});
  });

  it("does nothing without Umami credentials", async () => {
    delete process.env.UMAMI_API_TOKEN;

    expect(await fetchAiReferrals("site-1")).toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
