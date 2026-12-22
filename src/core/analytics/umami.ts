/**
 * ANALYTICS — Umami is the analytical layer; this app only sends normalised,
 * analytics-friendly events (never raw LLM answers).
 *
 * Use a dedicated Umami website per monitored domain (e.g. "example.com · AI
 * visibility") rather than the domain's traffic website: every server-side event
 * creates a session/visitor in Umami and would inflate real visitor counts.
 */

import { deadlineSignal } from "@/lib/deadline";

const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 ai-web-score";
const UMAMI_TIMEOUT_MS = 15_000;

export const MEASUREMENT_EVENT = "ai-visibility-measurement";

export type UmamiValue = string | number | boolean;

export interface MeasurementEvent {
  provider: string;
  model: string;
  promptId: string;
  promptCategory: string;
  intent: string;
  language: string;
  country: string;
  visibilityScore: number | null;
  mentionScore: number | null;
  citationScore: number | null;
  recommendationScore: number | null;
  shareOfVoice: number | null;
  accuracyScore: number | null;
  sentimentScore: number | null;
  mentioned: boolean;
  cited: boolean;
  recommendationPosition: number | null;
  competitorCount: number;
  durationMs: number | null;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  searchRequests: number;
  searchUsed: boolean;
  promptRole: string;
  scoringVersion: string;
}

export function umamiConfigured(): boolean {
  return Boolean(process.env.UMAMI_URL);
}

/** Drop null values (Umami event data must be string/number/boolean) and clamp strings. */
export function toEventData(e: MeasurementEvent): Record<string, UmamiValue> {
  const out: Record<string, UmamiValue> = {};
  for (const [k, v] of Object.entries(e)) {
    if (v === null || v === undefined) continue;
    out[k] = typeof v === "string" ? v.slice(0, 500) : typeof v === "number" ? Math.round(v * 1e6) / 1e6 : v;
  }
  return out;
}

export async function sendMeasurementEvent(args: {
  websiteId: string;
  hostname: string;
  event: MeasurementEvent;
  timestamp: Date;
}): Promise<void> {
  const base = process.env.UMAMI_URL;
  if (!base) throw new Error("UMAMI_URL is not set");
  const res = await fetch(`${base.replace(/\/$/, "")}/api/send`, {
    method: "POST",
    signal: deadlineSignal(UMAMI_TIMEOUT_MS),
    headers: { "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({
      type: "event",
      payload: {
        website: args.websiteId,
        hostname: args.hostname,
        url: `/ai-visibility/${args.event.provider}/${args.event.promptId}`,
        title: `${args.event.provider} · ${args.event.promptCategory}`,
        language: args.event.language,
        name: MEASUREMENT_EVENT,
        // Supported by recent Umami versions; attributes async results to the measurement time.
        timestamp: Math.floor(args.timestamp.getTime() / 1000),
        data: toEventData(args.event),
      },
    }),
  });
  if (!res.ok) throw new Error(`Umami ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

/**
 * How a click from an AI assistant's answer arrives on the website, per provider id (for reach weighting).
 * ChatGPT usually strips the referrer and marks the link with `utm_source=chatgpt.com` only, so counting
 * referrers alone misses most of its visits. Umami stores the referrer domain without `www.`.
 */
export const AI_SOURCES: Record<string, { referrers: string[]; utmSources: string[] }> = {
  "chatgpt-ui": { referrers: ["chatgpt.com", "chat.openai.com"], utmSources: ["chatgpt.com"] },
  "gemini-ui": { referrers: ["gemini.google.com"], utmSources: ["gemini"] },
  "perplexity-api": { referrers: ["perplexity.ai"], utmSources: [] },
  "claude-api": { referrers: ["claude.ai"], utmSources: [] },
  copilot: { referrers: ["copilot.microsoft.com", "copilot.com"], utmSources: [] },
};

const exactRegex = (values: string[]) =>
  `re.^(${values.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`;

/** Umami filter params for one provider: referrer OR utm_source, so a visit with both counts once. */
export function aiSourceParams(source: { referrers: string[]; utmSources: string[] }): URLSearchParams {
  const params = new URLSearchParams({ referrer: exactRegex(source.referrers) });
  if (source.utmSources.length) {
    params.set("utmSource", exactRegex(source.utmSources));
    params.set("match", "any");
  }
  return params;
}

/**
 * Read AI-assistant referral visitors for the domain's TRAFFIC website from the Umami
 * API. Used to weight providers by the reach they actually have for this domain.
 */
export async function fetchAiReferrals(trafficWebsiteId: string, days = 90): Promise<Record<string, number>> {
  const base = process.env.UMAMI_URL;
  const token = process.env.UMAMI_API_TOKEN;
  if (!base || !token) return {};
  const endAt = Date.now();
  const startAt = endAt - days * 86_400_000;
  const readVisitors = async (source: { referrers: string[]; utmSources: string[] }): Promise<number> => {
    const params = aiSourceParams(source);
    params.set("startAt", String(startAt));
    params.set("endAt", String(endAt));
    const res = await fetch(`${base.replace(/\/$/, "")}/api/websites/${trafficWebsiteId}/stats?${params}`, {
      headers: { Authorization: `Bearer ${token}`, "x-umami-api-key": token, Accept: "application/json" },
      signal: deadlineSignal(UMAMI_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Umami ${res.status}`);
    const body = (await res.json()) as { visitors?: number | { value?: number } };
    return typeof body.visitors === "object" ? Number(body.visitors?.value ?? 0) : Number(body.visitors ?? 0);
  };
  let counts: number[];
  try {
    counts = await Promise.all(Object.values(AI_SOURCES).map(readVisitors));
  } catch {
    // One failed provider would skew the shares of the rest, so the whole reading is dropped.
    return {};
  }
  const out: Record<string, number> = {};
  Object.keys(AI_SOURCES).forEach((provider, i) => {
    if (counts[i]! > 0) out[provider] = counts[i]!;
  });
  return out;
}

export function umamiDashboardUrl(websiteId: string | null): string | null {
  const base = process.env.UMAMI_URL;
  if (!base || !websiteId) return null;
  return `${base.replace(/\/$/, "")}/websites/${websiteId}`;
}
