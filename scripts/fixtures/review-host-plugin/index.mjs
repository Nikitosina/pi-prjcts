// A fake review provider with an Arcanum-style link, for the ⌘K review entry in scripts/pr-review-e2e.mjs. It serves every project and no real host.
const HEAD = "2".repeat(40);
const BASE = "1".repeat(40);

export default {
  name: "review-host",
  version: "1.0.0",
  register(api) {
    api.provide({
      prs: {
        id: "reviewhost",
        label: "ReviewHost",
        watchDocKind: "projects.reviewhost-pr-watch",
        url: (id) => `https://a.yandex-team.ru/review/${id}`,
        applies: () => true,
        list: async () => ({ prs: [], fetchedAtMs: Date.now(), error: null, rateLimitedUntilMs: null }),
        detail: async (_project, id) => ({
          id,
          title: `Review ${id}`,
          status: "open",
          url: `https://a.yandex-team.ru/review/${id}`,
          conflicts: false,
          counts: { ok: 0, failed: 0, running: 0 },
          failedChecks: [],
        }),
        parseRefs: () => [],
        published: async () => [],
        status: async () => ({ status: "open", merged: false, closed: false }),
        review: {
          capabilities: { viewedSync: false, annotations: false, issues: false, suggestions: false },
          authorize: async () => "reviewhost",
          snapshot: async (_project, id) => ({
            title: `Colleague change ${id}`,
            author: "colleague",
            head: HEAD,
            url: `https://a.yandex-team.ru/review/${id}`,
            iterations: [{ head: HEAD, base: BASE }],
            threads: [],
          }),
          files: async () => [{ path: "colleague.txt", status: "added", blob: "3".repeat(40), stats: { additions: 1, deletions: 0 } }],
          fileDiff: async () => "@@ -0,0 +1 @@\n+from the colleague\n",
          fileLines: async () => ["from the colleague"],
        },
      },
    });
  },
};
