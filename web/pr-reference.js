// A PR typed into ⌘K: what it names, and which review provider of the project serves it. Pure, so scripts can import it.

const BARE = /^#?([1-9][0-9]{0,8})$/;
// A PR link ends in <n>, then at most one known page; pasted and provider links are reduced the same way before they are compared.
const LINK_PATH = /^(.*\/(?:review|pull)\/)([1-9][0-9]{0,8})(?:\/(?:files|checks|details|commits(?:\/[0-9a-f]{4,40})?))?\/?$/;

/** { origin, prefix, id } of a PR link; owner and repository are case-insensitive, as GitHub's are. */
function linkOf(href) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const path = LINK_PATH.exec(url.pathname);
  return path ? { origin: url.origin, prefix: path[1].toLowerCase(), id: path[2] } : null;
}

/** { id, link: { origin, prefix } | null } for a number, `#n` or a PR URL; null for anything else. */
export function parsePrReference(text) {
  const input = String(text ?? "").trim();
  const bare = BARE.exec(input);
  if (bare) return { id: bare[1], link: null };
  const link = linkOf(input);
  return link ? { id: link.id, link } : null;
}

function serves(provider, reference) {
  if (!provider.canReview) return false;
  const own = linkOf(String(provider.urlTemplate).replace("{id}", reference.id));
  return !!own && own.id === reference.id && own.origin === reference.link.origin && own.prefix === reference.link.prefix;
}

// A URL no provider serves gets no provider and a reason; it never falls back to the first one.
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
