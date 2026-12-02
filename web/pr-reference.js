// A PR typed into ⌘K: what it names, and which review provider of the project serves it. Pure, so scripts can import it.

const BARE = /^#?([1-9][0-9]{0,8})$/;
// `.../review/<n>[/details]` (Arcanum), `.../pull/<n>[/files]` (GitHub): the part before <n> must equal the provider's own link.
const LINK_PATH = /^(.*\/(?:review|pull)\/)([1-9][0-9]{0,8})(?:\/[^/]+)?\/?$/;

/** { id, link: { origin, prefix } | null } for a number, `#n` or a PR URL; null for anything else. */
export function parsePrReference(text) {
  const input = String(text ?? "").trim();
  const bare = BARE.exec(input);
  if (bare) return { id: bare[1], link: null };
  let url;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const path = LINK_PATH.exec(url.pathname);
  return path ? { id: path[2], link: { origin: url.origin, prefix: path[1] } } : null;
}

function serves(provider, reference) {
  if (!provider.canReview) return false;
  try {
    const own = new URL(String(provider.urlTemplate).replace("{id}", reference.id));
    return own.origin === reference.link.origin && own.pathname === reference.link.prefix + reference.id;
  } catch {
    return false;
  }
}

/**
 * `providers` are the project's `prs` entries, `rows` its listed PRs. Null when the project has no review provider (nothing to offer);
 * otherwise { id, provider?, label, hint, problem? }: a URL no provider serves has no provider and says why, it never falls back.
 */
export function reviewTarget(reference, providers, rows) {
  const reviewers = providers.filter((p) => p.canReview);
  if (!reference || !reviewers.length) return null;
  const label = `Review PR #${reference.id}`;
  const provider = reference.link
    ? reviewers.find((p) => serves(p, reference))
    : (rows.find((p) => p.canReview && p.id === reference.id)?.provider ?? reviewers[0].provider);
  const chosen = reviewers.find((p) => p.provider === provider || p === provider);
  if (!chosen) {
    return { id: reference.id, label, hint: "no provider", problem: `No review provider of this project serves ${reference.link.origin}.` };
  }
  return { id: reference.id, provider: chosen.provider, label, hint: chosen.label ?? chosen.provider };
}
