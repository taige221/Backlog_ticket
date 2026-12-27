export const effortLabels = { auto: '默认', none: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高' };

// OpenRouter distinguishes an absent selector from a model accepting every level.
export function supportedEfforts(reasoning) {
  const levels = Object.keys(effortLabels);
  const supported = reasoning?.supported_efforts === null ? levels : reasoning?.supported_efforts;
  return Array.isArray(supported) ? levels.filter(level => level !== 'auto' && supported.includes(level) &&
    !(level === 'none' && reasoning.mandatory === true)) : [];
}
