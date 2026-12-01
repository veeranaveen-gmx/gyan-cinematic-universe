import type { ModelPricing, Usage } from './types.js';

export interface Cost {
  usd: number;
  /** False when something the call used has no known price, so `usd` is a lower bound. */
  priced: boolean;
}

const PER_MTOK = 1_000_000;

/** USD for one call. Cached input is billed at the cached price when there is one, otherwise at the normal input price. */
export function computeCost(usage: Usage, pricing: ModelPricing): Cost {
  let usd = 0;
  let priced = true;
  const charge = (quantity: number, unitPrice: number | null, per = 1): void => {
    if (quantity <= 0) return;
    if (unitPrice === null) {
      priced = false;
      return;
    }
    usd += (quantity * unitPrice) / per;
  };

  const cached = Math.min(usage.cachedInputTokens, usage.inputTokens);
  // Reference images have their own input rate on some models (GPT Image); without one they are ordinary input.
  const imageIn =
    pricing.imageInPerMTok != null ? Math.min(usage.imageInputTokens ?? 0, usage.inputTokens - cached) : 0;
  charge(imageIn, pricing.imageInPerMTok ?? null, PER_MTOK);
  charge(usage.inputTokens - cached - imageIn, pricing.inPerMTok, PER_MTOK);
  charge(cached, pricing.cachedInPerMTok ?? pricing.inPerMTok, PER_MTOK);
  const imageTokens = Math.min(usage.imageOutputTokens, usage.outputTokens);
  charge(usage.outputTokens - imageTokens, pricing.outPerMTok, PER_MTOK);
  charge(imageTokens, pricing.imageOutPerMTok, PER_MTOK);
  charge(usage.gpuSeconds, pricing.gpuSecond);
  // Duration-billed transcription has no price column yet; it is metered and marked unpriced.
  if (usage.audioSeconds > 0 && usage.inputTokens === 0) priced = false;

  return { usd: Math.round(usd * 1e8) / 1e8, priced };
}
