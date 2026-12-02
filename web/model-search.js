// Add-model search: models with credentials not yet chosen, best matches first (provider, then id prefix, then substring).
export const RESULT_LIMIT = 30;

export function searchModels(catalog, query, chosen, limit = RESULT_LIMIT) {
  const q = query.toLowerCase().trim();
  if (!q) return { shown: [], hidden: 0 };
  const rank = (item) => {
    const id = item.ref.slice(item.provider.length + 1).toLowerCase();
    if (item.provider.toLowerCase().startsWith(q)) return 0;
    if (id.startsWith(q)) return 1;
    return `${item.ref} ${item.name}`.toLowerCase().includes(q) ? 2 : 3;
  };
  const found = catalog
    .filter((item) => item.available && !chosen.includes(item.ref))
    .map((item) => ({ item, rank: rank(item) }))
    .filter((entry) => entry.rank < 3)
    .sort((a, b) => a.rank - b.rank)
    .map((entry) => entry.item);
  return { shown: found.slice(0, limit), hidden: Math.max(0, found.length - limit) };
}
