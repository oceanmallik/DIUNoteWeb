// ==================== ARCHIVE LOCALSTORAGE CACHE HELPER ====================
// Stores compact JSON metadata only (never PDF blobs, auth tokens, or code_content).
// Safe in private browsing or restricted environments where localStorage may throw.

export const TAXONOMY_CACHE_KEY = 'diu_archive_taxonomy_v1';
export const TOPIC_CACHE_PREFIX = 'diu_topic_files_v1_';

function hashString(input) {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function slugPart(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24);
}

/**
 * Builds a deterministic, collision-resistant localStorage key for a topic folder path.
 */
export function buildTopicCacheKey({ department, year, semester, subject, exam_type, topic } = {}) {
  const rawParts = [
    String(department ?? '').trim(),
    String(year ?? '').trim(),
    String(semester ?? '').trim(),
    String(subject ?? '').trim(),
    String(exam_type ?? '').trim(),
    String(topic ?? '').trim(),
  ];
  const canonical = rawParts.join('\u001f');
  const readable = [
    slugPart(rawParts[0]),
    slugPart(rawParts[3]),
    slugPart(rawParts[4]),
    slugPart(rawParts[5]),
  ].filter(Boolean).join('_');

  const suffix = hashString(canonical);
  return `${TOPIC_CACHE_PREFIX}${readable ? `${readable}_` : ''}${suffix}`;
}

function isQuotaExceededError(err) {
  if (!err) return false;
  return (
    err.name === 'QuotaExceededError' ||
    err.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    err.code === 22 ||
    err.code === 1014
  );
}

function getTopicCacheEntriesByAge() {
  const entries = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(TOPIC_CACHE_PREFIX)) continue;

      let updatedAt = 0;
      try {
        const parsed = JSON.parse(localStorage.getItem(k) || '');
        updatedAt = typeof parsed?.updatedAt === 'number' ? parsed.updatedAt : 0;
      } catch {
        // Corrupted entries sort first (updatedAt = 0) so they are evicted first.
        updatedAt = 0;
      }
      entries.push({ key: k, updatedAt });
    }
  } catch {
    return [];
  }

  entries.sort((a, b) => a.updatedAt - b.updatedAt);
  return entries;
}

/**
 * Loads a cached entry `{ data, updatedAt }` from localStorage.
 * Automatically removes corrupted or malformed entries and returns null.
 */
export function loadCache(key) {
  if (!key) return null;
  let raw = null;
  try {
    raw = localStorage.getItem(key);
  } catch {
    return null;
  }

  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !Object.prototype.hasOwnProperty.call(parsed, 'data') ||
      typeof parsed.updatedAt !== 'number'
    ) {
      removeCache(key);
      return null;
    }
    return parsed;
  } catch {
    removeCache(key);
    return null;
  }
}

/**
 * Removes a single cache key from localStorage safely.
 */
export function removeCache(key) {
  if (!key) return;
  try {
    localStorage.removeItem(key);
  } catch {
    // Ignore storage access errors in restricted/private environments.
  }
}

/**
 * Removes all cached topic file lists (`diu_topic_files_v1_*`).
 */
export function clearTopicFileCaches() {
  try {
    const keysToRemove = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(TOPIC_CACHE_PREFIX)) {
        keysToRemove.push(k);
      }
    }
    keysToRemove.forEach((k) => {
      try {
        localStorage.removeItem(k);
      } catch {
        // Ignore individual removal failures.
      }
    });
  } catch {
    // Ignore storage access errors.
  }
}

/**
 * Saves `{ data, updatedAt }` to localStorage.
 * On QuotaExceededError, evicts the oldest `diu_topic_files_v1_` entries first before retrying.
 * Returns true if saved, false if skipped or unavailable.
 */
export function saveCache(key, data) {
  if (!key) return false;

  let payload;
  try {
    payload = JSON.stringify({ data, updatedAt: Date.now() });
  } catch {
    return false;
  }

  try {
    localStorage.setItem(key, payload);
    return true;
  } catch (err) {
    if (!isQuotaExceededError(err)) {
      return false;
    }
  }

  // Evict oldest topic file caches one by one and retry writing.
  const evictable = getTopicCacheEntriesByAge().filter((entry) => entry.key !== key);
  for (const entry of evictable) {
    removeCache(entry.key);
    try {
      localStorage.setItem(key, payload);
      return true;
    } catch (retryErr) {
      if (!isQuotaExceededError(retryErr)) {
        return false;
      }
    }
  }

  return false;
}
