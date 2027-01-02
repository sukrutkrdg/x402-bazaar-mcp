import { MAX_PRICE_USD, PAY_ORIGIN } from "./pay-guard.mjs";

/** Just above the API's own 60 s limit, so that a paid answer is never cut off. */
export const REQUEST_TIMEOUT_MS = 65_000;

/** A fetch with a time limit. The limit also covers reading the body. */
export const boundedFetch = (input, init, ms = REQUEST_TIMEOUT_MS) =>
  fetch(input, { ...init, signal: AbortSignal.timeout(ms) });

/** What the agent reads when a call failed before there was an answer. */
export function failureText(err, mode) {
  const msg = err?.message ?? String(err);
  if (err?.name === "TimeoutError") {
    return mode === "free"
      ? "No complete answer in time. Try again later."
      : "No complete answer in time. This call may already have been charged: check your balance before you repeat it.";
  }
  // x402's own spending limit, or pay-guard.mjs: nothing was signed.
  if (/spendControls|filtered out by policies/.test(msg)) {
    return `Nothing was paid. The wallet only pays ${PAY_ORIGIN}'s own address, in USDC on Base, up to $${MAX_PRICE_USD} per call. Set X402_MAX_PRICE_USD higher to allow a larger payment.`;
  }
  if (/insufficient|balance|funds|exceeds/i.test(msg)) {
    return "Insufficient USDC balance on Base — fund the agent wallet (AGENT_PRIVATE_KEY address), or use X402_CREDIT_TOKEN.";
  }
  return msg;
}
