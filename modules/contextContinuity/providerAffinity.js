'use strict';

const crypto = require('crypto');

const PROCESS_AFFINITY_SECRET = crypto.randomBytes(32);
const DEFAULT_MAX_UNSUPPORTED = 1024;
const DEFAULT_KEY_FIELD = 'prompt_cache_key';
const RETENTION_FIELD = 'prompt_cache_retention';
const DEFAULT_ALLOWED_RETENTIONS = new Set(['in_memory', '24h']);
const REJECTION_PATTERN = /prompt_cache_key|prompt_cache_retention/i;
const MAX_PATTERN_LENGTH = 256;
const CACHE_KEY_PREFIX = 'vcp_cc_';

function isEnvDisabled(env = process.env) {
  return env?.CCE_DISABLED === '1' || String(env?.CCE_MODE || '').toLowerCase() === 'off';
}

function normalizeChannelUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const parsed = new URL(rawUrl.trim());
    // 只保留协议、主机端口与去尾斜杠路径，丢弃 userinfo / query / hash，防凭据与签名泄漏
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${pathname}`.toLowerCase();
  } catch {
    return rawUrl.trim().split(/[?#]/, 1)[0].replace(/\/+$/, '').toLowerCase();
  }
}

function matchSimpleGlob(value, pattern) {
  if (typeof value !== 'string' || typeof pattern !== 'string') return false;
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > MAX_PATTERN_LENGTH) return false;
  const target = value.toLowerCase();
  const pat = trimmed.toLowerCase();
  if (!pat.includes('*')) return target === pat;

  // 无回溯分段匹配，杜绝 ReDoS；不允许纯空白模式
  const parts = pat.split('*');
  let cursor = 0;
  for (let i = 0; i < parts.length; i++) {
    const segment = parts[i];
    if (!segment) continue;
    if (i === 0) {
      if (!target.startsWith(segment)) return false;
      cursor = segment.length;
    } else if (i === parts.length - 1) {
      if (!target.endsWith(segment) || target.length - segment.length < cursor) return false;
      cursor = target.length;
    } else {
      const idx = target.indexOf(segment, cursor);
      if (idx === -1) return false;
      cursor = idx + segment.length;
    }
  }
  return true;
}

function normalizeChannelEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const urlPattern = typeof entry.urlPattern === 'string' ? entry.urlPattern.trim() : '';
  const modelPattern = typeof entry.modelPattern === 'string' ? entry.modelPattern.trim() : '';
  if (!urlPattern || !modelPattern) return null;
  const keyField = typeof entry.keyField === 'string' && entry.keyField.trim()
    ? entry.keyField.trim()
    : DEFAULT_KEY_FIELD;
  return {
    id: typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim().slice(0, 64) : 'unnamed',
    urlPattern,
    modelPattern,
    supportsPromptCacheKey: entry.supportsPromptCacheKey === true,
    supportsRetention: entry.supportsRetention === true,
    allowedRetentions: Array.isArray(entry.allowedRetentions)
      ? entry.allowedRetentions.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim())
      : null,
    keyField,
    maxKeyLength: Number.isInteger(entry.maxKeyLength) && entry.maxKeyLength >= 16 && entry.maxKeyLength <= 256
      ? entry.maxKeyLength
      : 64,
  };
}

function normalizeAffinityConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const channels = Array.isArray(src.channels)
    ? src.channels.map(normalizeChannelEntry).filter(Boolean)
    : [];
  const rawRetention = typeof src.retention === 'string' ? src.retention.trim() : '';
  return {
    channels,
    retention: rawRetention || null,
    maxUnsupportedCache: Number.isInteger(src.maxUnsupportedCache) && src.maxUnsupportedCache >= 1
      ? Math.min(src.maxUnsupportedCache, 10000)
      : DEFAULT_MAX_UNSUPPORTED,
  };
}

function matchChannelCapability(channels, rawUrl, rawModel) {
  if (!Array.isArray(channels) || channels.length === 0) return null;
  const url = normalizeChannelUrl(rawUrl);
  const model = typeof rawModel === 'string' ? rawModel.trim() : '';
  if (!url || !model) return null;

  for (let i = 0; i < channels.length; i++) {
    const rawEntry = channels[i];
    const entry = rawEntry && typeof rawEntry.urlPattern === 'string' && rawEntry.supportsPromptCacheKey === true
      ? normalizeChannelEntry(rawEntry)
      : null;
    if (!entry) continue;
    if (matchSimpleGlob(url, entry.urlPattern) && matchSimpleGlob(model, entry.modelPattern)) {
      return entry;
    }
  }
  return null;
}

function derivePromptCacheKey(identity, { url, model, secret, maxKeyLength = 64 } = {}) {
  const sessionIdentity = typeof identity?.sessionIdentity === 'string'
    ? identity.sessionIdentity.trim()
    : '';
  // 严格话题隔离：缺失可信会话标识时不回退到全局或角色级共享键，拒绝注入
  if (!sessionIdentity) return null;
  const normUrl = normalizeChannelUrl(url);
  const normModel = typeof model === 'string' ? model.trim().toLowerCase() : '';
  if (!normUrl || !normModel) return null;

  const userScope = typeof identity?.userScope === 'string' ? identity.userScope.trim() : '';
  const agent = typeof identity?.agent === 'string' ? identity.agent.trim() : '';
  const branch = typeof identity?.branch === 'string' ? identity.branch.trim() : '';
  const keyMaterial = secret || PROCESS_AFFINITY_SECRET;

  const digest = crypto
    .createHmac('sha256', keyMaterial)
    .update('pck:v1|')
    .update(JSON.stringify([userScope, agent, sessionIdentity, branch, normUrl, normModel]))
    .digest('hex');

  const available = Math.max(16, maxKeyLength - CACHE_KEY_PREFIX.length);
  return `${CACHE_KEY_PREFIX}${digest.slice(0, Math.min(24, available))}`;
}

function extractBodyJson(options) {
  if (!options || typeof options.body !== 'string' || !options.body) return null;
  try {
    const parsed = JSON.parse(options.body);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function stripInjectedAffinityFields(options, injectedFields) {
  if (!Array.isArray(injectedFields) || injectedFields.length === 0) return options;
  const body = extractBodyJson(options);
  if (!body) return options;
  let mutated = false;
  for (let i = 0; i < injectedFields.length; i++) {
    const field = injectedFields[i];
    if (Object.prototype.hasOwnProperty.call(body, field)) {
      delete body[field];
      mutated = true;
    }
  }
  if (!mutated) return options;
  return { ...options, body: JSON.stringify(body) };
}

class ProviderAffinityController {
  constructor(options = {}) {
    this._secret = options.secret || PROCESS_AFFINITY_SECRET;
    this._config = normalizeAffinityConfig(options.config);
    this._unsupported = new Set();
    this._stats = {
      applied: 0,
      explicitPreserved: 0,
      rejected: 0,
      skippedUnknown: 0,
      skippedMissingIdentity: 0,
      skippedUnsupported: 0,
    };
  }

  updateConfig(config) {
    this._config = normalizeAffinityConfig(config);
    while (this._unsupported.size > this._config.maxUnsupportedCache) {
      const oldest = this._unsupported.values().next().value;
      if (oldest === undefined) break;
      this._unsupported.delete(oldest);
    }
  }

  getUnsupportedCount() {
    return this._unsupported.size;
  }

  getStats() {
    return {
      ...this._stats,
      unsupportedCount: this._unsupported.size,
    };
  }

  isUnsupported(channelKey) {
    return Boolean(channelKey && this._unsupported.has(channelKey));
  }

  markUnsupported(channelKey) {
    if (!channelKey || typeof channelKey !== 'string') return;
    this._stats.rejected += 1;
    if (this._unsupported.has(channelKey)) return;
    while (this._unsupported.size >= this._config.maxUnsupportedCache) {
      const oldest = this._unsupported.values().next().value;
      if (oldest === undefined) break;
      this._unsupported.delete(oldest);
    }
    this._unsupported.add(channelKey);
  }

  clear() {
    this._unsupported.clear();
    this._stats.applied = 0;
    this._stats.explicitPreserved = 0;
    this._stats.rejected = 0;
    this._stats.skippedUnknown = 0;
    this._stats.skippedMissingIdentity = 0;
    this._stats.skippedUnsupported = 0;
  }

  apply(url, options, context = {}) {
    const passthrough = (reason) => ({
      options,
      applied: false,
      reason,
      channelKey: null,
      channelId: null,
      injectedFields: [],
      explicitKeyPreserved: false,
    });

    if (context.enabled !== true || isEnvDisabled(context.env)) {
      return passthrough('disabled');
    }

    const body = extractBodyJson(options);
    if (!body) {
      return passthrough('non_json_body');
    }

    const effectiveModel = (typeof body.model === 'string' && body.model.trim())
      ? body.model.trim()
      : (typeof context.model === 'string' ? context.model.trim() : '');
    const normUrl = normalizeChannelUrl(url);
    if (!normUrl || !effectiveModel) {
      return passthrough('missing_target');
    }

    const config = context.config ? normalizeAffinityConfig(context.config) : this._config;
    const capability = matchChannelCapability(config.channels, normUrl, effectiveModel);
    if (!capability) {
      this._stats.skippedUnknown += 1;
      return passthrough('unknown_channel');
    }

    const channelKey = `${normUrl}|${effectiveModel.toLowerCase()}`;
    if (this._unsupported.has(channelKey)) {
      this._stats.skippedUnsupported += 1;
      return passthrough('unsupported_channel');
    }

    const keyField = capability.keyField;
    const hasExplicitKey = Object.prototype.hasOwnProperty.call(body, keyField) && body[keyField] !== undefined;
    if (hasExplicitKey) {
      this._stats.explicitPreserved += 1;
      return {
        options,
        applied: false,
        reason: 'explicit_key_preserved',
        channelKey,
        channelId: capability.id,
        injectedFields: [],
        explicitKeyPreserved: true,
      };
    }

    const cacheKey = derivePromptCacheKey(context.identity, {
      url: normUrl,
      model: effectiveModel,
      secret: this._secret,
      maxKeyLength: capability.maxKeyLength,
    });
    if (!cacheKey) {
      this._stats.skippedMissingIdentity += 1;
      return passthrough('missing_identity');
    }

    const nextBody = { ...body, [keyField]: cacheKey };
    const injectedFields = [keyField];

    // 留存策略默认严格关闭：仅在显式配置 retention 且渠道声明 supportsRetention 时注入
    if (config.retention && capability.supportsRetention === true) {
      const allowed = capability.allowedRetentions
        ? new Set(capability.allowedRetentions)
        : DEFAULT_ALLOWED_RETENTIONS;
      const hasExplicitRetention = Object.prototype.hasOwnProperty.call(body, RETENTION_FIELD)
        && body[RETENTION_FIELD] !== undefined;
      if (!hasExplicitRetention && allowed.has(config.retention)) {
        nextBody[RETENTION_FIELD] = config.retention;
        injectedFields.push(RETENTION_FIELD);
      }
    }

    this._stats.applied += 1;
    return {
      options: { ...options, body: JSON.stringify(nextBody) },
      applied: true,
      reason: 'injected',
      channelKey,
      channelId: capability.id,
      injectedFields,
      explicitKeyPreserved: false,
      keyDigestPreview: cacheKey.slice(0, CACHE_KEY_PREFIX.length + 8),
    };
  }

  async isRejection(response) {
    if (!response || response.status !== 400 || typeof response.clone !== 'function') {
      return false;
    }
    try {
      const text = await response.clone().text();
      return REJECTION_PATTERN.test(String(text || ''));
    } catch {
      return false;
    }
  }

  stripInjected(options, injectedFields) {
    return stripInjectedAffinityFields(options, injectedFields);
  }
}

module.exports = {
  DEFAULT_KEY_FIELD,
  RETENTION_FIELD,
  REJECTION_PATTERN,
  CACHE_KEY_PREFIX,
  normalizeChannelUrl,
  matchSimpleGlob,
  normalizeChannelEntry,
  normalizeAffinityConfig,
  matchChannelCapability,
  derivePromptCacheKey,
  stripInjectedAffinityFields,
  ProviderAffinityController,
};
