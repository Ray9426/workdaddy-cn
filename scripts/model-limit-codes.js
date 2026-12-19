'use strict';

// WorkBuddy 5.13.2 renderer error-code semantics (isQuotaExhaustedBizCode):
//   6000                      → request frequency limit (retry later, not exhaustion)
//   6003/6004/6007/6008/14024 → current-model usage limit (hourly / daily caps)
//   14001/14012/14013/14014/14018/14019/14022/14023/11145 → account quota / credits exhausted
//
// These are the codes the panel records as per-account "model limit" rows.
const FREQUENCY_LIMIT_REASON_CODES = Object.freeze([6000]);
const MODEL_USAGE_LIMIT_REASON_CODES = Object.freeze([6003, 6004, 6007, 6008, 14024]);
const MODEL_RATE_LIMIT_REASON_CODES = Object.freeze([6000, 6003, 6004, 6007, 6008, 14024]);

function isModelUsageLimitCode(code) {
  const value = Number(code);
  return Number.isSafeInteger(value) && MODEL_USAGE_LIMIT_REASON_CODES.includes(value);
}

function isFrequencyLimitCode(code) {
  const value = Number(code);
  return Number.isSafeInteger(value) && FREQUENCY_LIMIT_REASON_CODES.includes(value);
}

function isSupportedModelRateLimitCode(code) {
  const value = Number(code);
  return Number.isSafeInteger(value) && MODEL_RATE_LIMIT_REASON_CODES.includes(value);
}

module.exports = {
  FREQUENCY_LIMIT_REASON_CODES,
  MODEL_USAGE_LIMIT_REASON_CODES,
  MODEL_RATE_LIMIT_REASON_CODES,
  isModelUsageLimitCode,
  isFrequencyLimitCode,
  isSupportedModelRateLimitCode,
};