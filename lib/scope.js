/**
 * Shared scope vocabulary for 心络: projects, 境 (domains) and 物 (objects).
 * Stored labels are always canonical; old/free-text values are aliases and can
 * be resolved to a canonical label. Aliases never rewrite 定见 or 别枝.
 */

/** A small starter vocabulary for a fresh archive; users may add their own. */
export const STARTER_DOMAINS = Object.freeze([
  '视觉与命名', '产品与机制', '协作与记忆', '工程实现', '验收与评审', '分发与生态', '服务与运维',
]);

function cloneEntry(entry) {
  return {
    name: String(entry.name || '').trim(),
    aliases: Array.isArray(entry.aliases) ? entry.aliases.map(alias => String(alias).trim()).filter(Boolean) : [],
  };
}

export function starterTaxonomy() {
  return {
    version: 1,
    projects: [],
    domains: STARTER_DOMAINS.map(name => ({ name, aliases: [] })),
    objects: [],
  };
}

/** Ensure the taxonomy arrays exist and each entry has the canonical shape. */
export function normalizeTaxonomy(value) {
  const base = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const result = { version: 1 };
  for (const key of ['projects', 'domains', 'objects']) {
    const entries = Array.isArray(base[key]) ? base[key] : [];
    const seen = new Set();
    result[key] = [];
    for (const raw of entries) {
      const entry = typeof raw === 'string' ? { name: raw, aliases: [] } : cloneEntry(raw);
      if (!entry.name || seen.has(entry.name)) continue;
      seen.add(entry.name);
      result[key].push(entry);
    }
  }
  return result;
}

function findCanonical(entries, value) {
  const wanted = String(value ?? '').trim().toLowerCase();
  if (!wanted) return null;
  for (const entry of entries) {
    if (entry.name.toLowerCase() === wanted) return entry.name;
    if (entry.aliases.some(alias => alias.toLowerCase() === wanted)) return entry.name;
  }
  return null;
}

function register(entries, value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  const found = findCanonical(entries, text);
  if (found) return found;
  entries.push({ name: text, aliases: [] });
  return text;
}

/**
 * Resolve an input record's project/domain/objects against the state taxonomy.
 * Unknown labels become new canonical entries (structured, never thrown away).
 * Mutates state.taxonomy and returns the normalized scope fields.
 */
export function canonicalizeScope(state, normalized) {
  const taxonomy = normalizeTaxonomy(state.taxonomy);
  state.taxonomy = taxonomy;
  const project = normalized.project ? register(taxonomy.projects, normalized.project) : '';
  const domain = register(taxonomy.domains, normalized.domain);
  const objects = [...new Set((normalized.objects || []).map(object => register(taxonomy.objects, object)).filter(Boolean))];
  return { project, domain, objects };
}
