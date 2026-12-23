import { describe, expect, it, vi } from "vite-plus/test";
import {
  buildReleaseSummaryPayload,
  createFallbackReleaseNotes,
  extractPullRequestNumbers,
  generateReleaseNotesBody,
  getHighlightLimit,
  normalizeRepositoryUrl,
  parseAndValidateReleaseNotes,
  renderReleaseNotes,
  validateReleaseNotes
} from "./releaseNotes.mjs";

const evidence = [
  {
    shortHash: "abc1234",
    subject: "feat(diff): preserve text selections (#41)",
    body: "",
    changedFiles: "M src/diff.ts",
    patch: "+preserveSelection()"
  },
  {
    shortHash: "def5678",
    subject: "fix(history): refresh commits on tab open (#42)",
    body: "",
    changedFiles: "M src/history.ts",
    patch: "+refreshHistory()"
  }
];

describe("release-note generation contract", () => {
  it("builds a structured request with aligned rules", () => {
    const payload = buildReleaseSummaryPayload({
      model: "anthropic/claude-sonnet-5.6",
      currentTag: "v1.2.3",
      previousTag: "v1.2.2",
      evidence
    });

    const systemPrompt = payload.messages[0].content;
    const userPrompt = payload.messages[1].content;

    expect(payload.model).toBe("anthropic/claude-sonnet-5.6");
    expect(payload).not.toHaveProperty("temperature");
    expect(payload.provider.require_parameters).toBe(true);
    expect(payload.reasoning).toEqual({ effort: "medium" });
    expect(payload.max_tokens).toBe(16_000);
    expect(payload.response_format.type).toBe("json_schema");
    expect(systemPrompt).toContain("Write for Git users");
    expect(systemPrompt).toContain("Represent the complete release range");
    expect(systemPrompt).toContain("They are counted automatically");
    expect(systemPrompt).toContain("at most 5 highlights");
    expect(systemPrompt).toContain("possessive apostrophes");
    expect(systemPrompt).toContain("should, would, may, might, could");
    expect(systemPrompt).toContain("diff stat");
    expect(systemPrompt).toContain("Order items within each section by user impact");
    expect(systemPrompt).toContain("pull request links are added automatically");
    expect(payload.response_format.json_schema.schema.required).toEqual([
      "actionRequired",
      "highlights"
    ]);
    expect(userPrompt).toContain("Good feature item:");
    expect(userPrompt).toContain("--- commit abc1234 ---");
    expect(userPrompt).toContain("--- commit def5678 ---");
  });

  it("parses fenced JSON and renders only nonempty sections", () => {
    const raw = [
      "```json",
      JSON.stringify({
        actionRequired: [],
        highlights: [{
          text: "Githead keeps selected diff text active while syntax colors load.",
          evidence: ["abc1234"]
        }]
      }),
      "```"
    ].join("\n");

    const result = parseAndValidateReleaseNotes(raw, ["abc1234", "def5678"]);

    expect(result.errors).toEqual([]);
    expect(renderReleaseNotes(result.document)).toBe([
      "## Highlights",
      "",
      "- Githead keeps selected diff text active while syntax colors load."
    ].join("\n"));
  });

  it("renders clickable PR links and counts the commits that no item cites", () => {
    const commits = [
      ...evidence,
      { shortHash: "aaa0001", subject: "fix(git): handle a rare path (#43)" },
      { shortHash: "aaa0002", subject: "fix(git): handle another rare path (#44)" },
      { shortHash: "aaa0003", subject: "chore(deps): update dependencies (#45)" },
      { shortHash: "aaa0004", subject: "perf(git): trim a small delay (#46)" },
      { shortHash: "aaa0005", subject: "chore: bump version to 1.2.3" },
      { shortHash: "aaa0006", subject: "docs: update the guide" }
    ];
    const document = {
      actionRequired: [],
      highlights: [{
        text: "Githead keeps selected diff text active and refreshes commit history when tabs open.",
        evidence: ["def5678", "abc1234"]
      }]
    };

    expect(renderReleaseNotes(document, {
      evidence: commits,
      repositoryUrl: "https://github.com/warheadent/Githead.git"
    })).toBe([
      "## Highlights",
      "",
      "- Githead keeps selected diff text active and refreshes commit history when tabs open. ([#41](https://github.com/warheadent/Githead/pull/41), [#42](https://github.com/warheadent/Githead/pull/42))",
      "",
      "Plus 1 smaller improvement, 2 fixes, and 1 internal change."
    ].join("\n"));

    expect(renderReleaseNotes(document, { evidence })).toContain("when tabs open. (#41, #42)");

    const alreadyLinked = {
      actionRequired: [],
      highlights: [{ text: "Githead keeps selected text in pull request #41.", evidence: ["abc1234"] }]
    };

    expect(renderReleaseNotes(alreadyLinked, { evidence: [evidence[0]] })).toBe(
      "## Highlights\n\n- Githead keeps selected text in pull request #41."
    );
  });

  it("shows only counts when a release has no highlights", () => {
    expect(renderReleaseNotes({ actionRequired: [], highlights: [] }, { evidence: [evidence[1]] }))
      .toBe("This release contains 1 fix.");
  });

  it("scales the highlight limit and counts highlights dropped above it", () => {
    expect([1, 10, 12, 20, 80].map(getHighlightLimit)).toEqual([5, 5, 6, 10, 10]);

    const commits = Array.from({ length: 7 }, (_, index) => ({ shortHash: `feat00${index}`, subject: `feat: add tool ${index}` }));
    const items = commits.map((commit, index) => ({ text: `Githead adds tool ${index}.`, evidence: [commit.shortHash] }));
    const body = renderReleaseNotes({ actionRequired: items, highlights: [] }, { evidence: commits });
    const trimmed = renderReleaseNotes({ actionRequired: [], highlights: items }, { evidence: commits });

    expect(body).toContain("Githead adds tool 6.");
    expect(trimmed).toContain("Githead adds tool 4.");
    expect(trimmed).not.toContain("Githead adds tool 5.");
    expect(trimmed).toContain("Plus 2 smaller improvements.");
  });

  it("keeps the prompt's good examples valid under validateReleaseNotes", () => {
    const payload = buildReleaseSummaryPayload({
      model: "anthropic/claude-sonnet-5.6",
      currentTag: "v1.2.3",
      previousTag: "v1.2.2",
      evidence
    });

    const goodMatches = Array.from(
      payload.messages[1].content.matchAll(/^Good [^:]+: "(.+)"$/gm),
      (match) => match[1]
    );

    expect(goodMatches).toHaveLength(2);
    expect(validateReleaseNotes({
      actionRequired: [],
      highlights: goodMatches.map((text) => ({ text, evidence: ["abc1234"] }))
    }, ["abc1234", "def5678"])).toEqual([]);
  });

  it("rejects unsupported evidence, repeated evidence in one item, duplicate text, and excess items", () => {
    const document = {
      actionRequired: [],
      highlights: [
        { text: "Githead adds a visible feature.", evidence: ["abc1234", "abc1234"] },
        { text: "Githead adds a visible feature.", evidence: ["missing"] },
        { text: "Githead adds feature three.", evidence: ["abc1234"] },
        { text: "Githead adds feature four.", evidence: ["abc1234"] },
        { text: "Githead adds feature five.", evidence: ["abc1234"] },
        { text: "Githead adds feature six.", evidence: ["abc1234"] },
        { text: "Githead adds feature seven.", evidence: ["abc1234"] },
        { text: "Githead adds feature eight.", evidence: ["abc1234"] }
      ],
      internalChanges: [],
      dependencyUpdates: []
    };

    const errors = validateReleaseNotes(document, ["abc1234"]);

    expect(errors).toEqual(expect.arrayContaining([
      expect.stringContaining("lists abc1234 more than once"),
      expect.stringContaining("duplicates another item"),
      expect.stringContaining("unknown commit: missing"),
      expect.stringContaining("contains 8 highlights. The maximum is 5.")
    ]));
  });

  it("rejects long sentences, implementation jargon, hedging words, and contractions", () => {
    const document = {
      actionRequired: [],
      highlights: [{
        text: "Githead's powerful renderers should provide a very long description that contains far too many words for one clear release note sentence about diff stats in the application.",
        evidence: ["abc1234"]
      }]
    };

    const errors = validateReleaseNotes(document, ["abc1234"]);

    expect(errors).toEqual(expect.arrayContaining([
      expect.stringContaining("contraction or possessive apostrophe"),
      expect.stringContaining('forbidden phrase "should"'),
      expect.stringContaining('forbidden phrase "renderers"'),
      expect.stringContaining('forbidden phrase "powerful"'),
      expect.stringMatching(/\d+-word sentence/)
    ]));
  });

  it("extracts PR numbers from squash and merge subjects and normalizes repo URLs", () => {
    expect(extractPullRequestNumbers({ subject: "chore(deps): update dependencies (#45)" })).toEqual([45]);
    expect(extractPullRequestNumbers({ subject: "Merge pull request #29 from owner/branch" })).toEqual([29]);
    expect(extractPullRequestNumbers({ subject: "merge: #39 from owner/v2-rework" })).toEqual([39]);
    expect(extractPullRequestNumbers({ subject: "fix(diff): handle #123 edge case" })).toEqual([]);

    expect(normalizeRepositoryUrl("https://github.com/warheadent/Githead.git")).toBe("https://github.com/warheadent/Githead");
    expect(normalizeRepositoryUrl("git@github.com:warheadent/Githead.git")).toBe("https://github.com/warheadent/Githead");
    expect(normalizeRepositoryUrl("ssh://git@github.com/warheadent/Githead.git")).toBe("https://github.com/warheadent/Githead");
    expect(normalizeRepositoryUrl("https://github.com")).toBeNull();
  });

  it("creates an accurate fallback that lists features and counts the rest", () => {
    const body = createFallbackReleaseNotes([
      { shortHash: "abc1234", subject: "feat(diff): add line wrapping (#41)" },
      { shortHash: "def5678", subject: "fix(history): refresh commits on tab open" },
      { shortHash: "jkl3456", subject: "refactor(main): unify background task cancellation" },
      { shortHash: "mno7890", subject: "chore(deps): update dependencies to latest releases (#45)" },
      { shortHash: "pqr1234", subject: "chore: bump version to 0.66.1" },
      { shortHash: "ghi9012", subject: "test(history): add refresh coverage" }
    ], {
      repositoryUrl: "https://github.com/warheadent/Githead"
    });

    expect(body).toContain("## Highlights");
    expect(body).toContain("- Githead now includes line wrapping. ([#41](https://github.com/warheadent/Githead/pull/41))");
    expect(body).toContain("Plus 1 fix and 2 internal changes.");
    expect(body).not.toContain("refresh commits");
    expect(body).not.toContain("coverage");
    expect(body).not.toContain("bump version");
  });
});

describe("generateReleaseNotesBody", () => {
  const repositoryUrl = "https://github.com/warheadent/Githead";
  const payload = { model: "anthropic/claude-sonnet-5.6", messages: [{ role: "system", content: "rules" }] };
  const validBody = JSON.stringify({
    actionRequired: [],
    highlights: [{ text: "Githead keeps selected diff text active while syntax colors load.", evidence: ["abc1234"] }]
  });

  it("renders the first valid response", async () => {
    const requestSummary = vi.fn().mockResolvedValue({ body: validBody, serviceTier: "flex" });

    const notes = await generateReleaseNotesBody({ payload, evidence, repositoryUrl, requestSummary, log: vi.fn() });

    expect(requestSummary).toHaveBeenCalledTimes(1);
    expect(notes.usedFallback).toBe(false);
    expect(notes.serviceTier).toBe("flex");
    expect(notes.body).toContain("Githead keeps selected diff text active");
  });

  it("retries the original request once when the first response is empty", async () => {
    const requestSummary = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ body: validBody, serviceTier: "default" });

    const notes = await generateReleaseNotesBody({ payload, evidence, repositoryUrl, requestSummary, log: vi.fn() });

    expect(requestSummary).toHaveBeenCalledTimes(2);
    expect(requestSummary.mock.calls[1][0]).toBe(payload);
    expect(notes.usedFallback).toBe(false);
    expect(notes.serviceTier).toBe("default");
  });

  it("falls back to conventional-commit notes when both responses are empty", async () => {
    const requestSummary = vi.fn().mockResolvedValue(null);
    const log = vi.fn();

    const notes = await generateReleaseNotesBody({ payload, evidence, repositoryUrl, requestSummary, log });

    expect(requestSummary).toHaveBeenCalledTimes(2);
    expect(notes.usedFallback).toBe(true);
    expect(notes.body).toBe(createFallbackReleaseNotes(evidence, { repositoryUrl }));
    expect(log).toHaveBeenCalledWith("::warning::Using the conventional-commit fallback for release notes.");
  });

  it("repairs an invalid response and falls back when the repair is empty", async () => {
    const requestSummary = vi.fn()
      .mockResolvedValueOnce({ body: "not json", serviceTier: "flex" })
      .mockResolvedValueOnce(null);

    const notes = await generateReleaseNotesBody({ payload, evidence, repositoryUrl, requestSummary, log: vi.fn() });

    expect(requestSummary).toHaveBeenCalledTimes(2);
    expect(requestSummary.mock.calls[1][0].messages.at(-2)).toEqual({ role: "assistant", content: "not json" });
    expect(notes.usedFallback).toBe(true);
  });

  const bodyWith = (text, hash = "abc1234") => JSON.stringify({ actionRequired: [], highlights: [{ text, evidence: [hash] }] });
  const longSentence = `Githead ${"really ".repeat(24)}works.`;

  it("publishes the repaired response when only style problems remain", async () => {
    const requestSummary = vi.fn()
      .mockResolvedValueOnce({ body: bodyWith(`Githead's ${longSentence}`), serviceTier: "flex" })
      .mockResolvedValueOnce({ body: bodyWith(longSentence), serviceTier: "default" });
    const log = vi.fn();

    const notes = await generateReleaseNotesBody({ payload, evidence, repositoryUrl, requestSummary, log });

    expect(notes.usedFallback).toBe(false);
    expect(notes.serviceTier).toBe("default");
    expect(notes.body).toContain(`- ${longSentence}`);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Publishing release notes with style problems: highlights[0].text contains a 26-word sentence."));
  });

  it("publishes the first response when only the repair is unusable", async () => {
    const requestSummary = vi.fn()
      .mockResolvedValueOnce({ body: bodyWith(longSentence), serviceTier: "flex" })
      .mockResolvedValueOnce({ body: bodyWith("Githead adds a feature.", "missing"), serviceTier: "default" });

    const notes = await generateReleaseNotesBody({ payload, evidence, repositoryUrl, requestSummary, log: vi.fn() });

    expect(notes.usedFallback).toBe(false);
    expect(notes.serviceTier).toBe("flex");
    expect(notes.body).toContain(longSentence);
  });

  it("never publishes a response that cites an unknown commit", async () => {
    const requestSummary = vi.fn().mockResolvedValue({ body: bodyWith("Githead adds a feature.", "missing"), serviceTier: "flex" });

    const notes = await generateReleaseNotesBody({ payload, evidence, repositoryUrl, requestSummary, log: vi.fn() });

    expect(notes.usedFallback).toBe(true);
    expect(notes.body).not.toContain("Githead adds a feature.");
  });
});
