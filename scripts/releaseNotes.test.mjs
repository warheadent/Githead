import { describe, expect, it, vi } from "vite-plus/test";
import {
  buildReleaseSummaryPayload,
  createFallbackReleaseNotes,
  extractPullRequestNumbers,
  generateReleaseNotesBody,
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
  it("builds a structured request with aligned rules and dependency-update support", () => {
    const payload = buildReleaseSummaryPayload({
      model: "anthropic/claude-haiku-5.5",
      currentTag: "v1.2.3",
      previousTag: "v1.2.2",
      evidence
    });

    const systemPrompt = payload.messages[0].content;
    const userPrompt = payload.messages[1].content;

    expect(payload.model).toBe("anthropic/claude-haiku-5.5");
    expect(payload).not.toHaveProperty("temperature");
    expect(payload.provider.require_parameters).toBe(true);
    expect(payload.reasoning.max_tokens).toBeLessThan(payload.max_tokens);
    expect(payload.max_tokens - payload.reasoning.max_tokens).toBeGreaterThanOrEqual(2_000);
    expect(payload.response_format.type).toBe("json_schema");
    expect(systemPrompt).toContain("Write for Git users");
    expect(systemPrompt).toContain("Represent the complete release range");
    expect(systemPrompt).toContain("internalChanges");
    expect(systemPrompt).toContain("dependencyUpdates");
    expect(systemPrompt).toContain("at most 8 items total");
    expect(systemPrompt).toContain("possessive apostrophes");
    expect(systemPrompt).toContain("should, would, may, might, could");
    expect(systemPrompt).toContain("diff stat");
    expect(systemPrompt).toContain("Order items within each section by user impact");
    expect(systemPrompt).toContain("pull request links are added automatically");
    expect(payload.response_format.json_schema.schema.required).toEqual([
      "actionRequired",
      "highlights",
      "fixes",
      "internalChanges",
      "dependencyUpdates"
    ]);
    expect(userPrompt).toContain("Good feature item:");
    expect(userPrompt).toContain("Good dependency item:");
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
        }],
        fixes: [],
        internalChanges: [],
        dependencyUpdates: []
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

  it("renders clickable PR links from evidence commits and supports dependency updates", () => {
    const depsEvidence = [
      {
        shortHash: "8c891c1",
        subject: "chore(deps): update dependencies to latest releases (#45)",
        body: "",
        changedFiles: "M package.json",
        patch: ""
      },
      ...evidence
    ];
    const document = {
      actionRequired: [],
      highlights: [{
        text: "Githead keeps selected diff text active and refreshes commit history when tabs open.",
        evidence: ["def5678", "abc1234"]
      }],
      fixes: [],
      internalChanges: [],
      dependencyUpdates: [
        {
          text: "Githead now runs on Electron 45.5.0 and updates `effect` to 4.1.7 and `@sentry/electron` to 8.5.0.",
          evidence: ["8c891c1"]
        },
        {
          text: "Build and test tooling move to Vite+ 1.8.0 and jsdom 31.0.1.",
          evidence: ["8c891c1"]
        }
      ]
    };

    expect(validateReleaseNotes(document, ["8c891c1", "abc1234", "def5678"])).toEqual([]);

    expect(renderReleaseNotes(document, {
      evidence: depsEvidence,
      repositoryUrl: "https://github.com/warheadent/Githead.git"
    })).toBe([
      "## Highlights",
      "",
      "- Githead keeps selected diff text active and refreshes commit history when tabs open. ([#41](https://github.com/warheadent/Githead/pull/41), [#42](https://github.com/warheadent/Githead/pull/42))",
      "",
      "## Dependency updates",
      "",
      "- Githead now runs on Electron 45.5.0 and updates `effect` to 4.1.7 and `@sentry/electron` to 8.5.0. ([#45](https://github.com/warheadent/Githead/pull/45))",
      "- Build and test tooling move to Vite+ 1.8.0 and jsdom 31.0.1. ([#45](https://github.com/warheadent/Githead/pull/45))"
    ].join("\n"));

    expect(renderReleaseNotes(document, { evidence: depsEvidence })).toContain(
      "- Githead now runs on Electron 45.5.0 and updates `effect` to 4.1.7 and `@sentry/electron` to 8.5.0. (#45)"
    );

    const alreadyLinked = {
      actionRequired: [],
      highlights: [],
      fixes: [],
      internalChanges: [],
      dependencyUpdates: [{
        text: "Githead now runs on Electron 45.5.0 in pull request #45.",
        evidence: ["8c891c1"]
      }]
    };

    expect(renderReleaseNotes(alreadyLinked, {
      evidence: depsEvidence,
      repositoryUrl: "https://github.com/warheadent/Githead"
    })).toBe([
      "## Dependency updates",
      "",
      "- Githead now runs on Electron 45.5.0 in pull request #45."
    ].join("\n"));
  });

  it("keeps the prompt's good examples valid under validateReleaseNotes", () => {
    const payload = buildReleaseSummaryPayload({
      model: "anthropic/claude-haiku-5.5",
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
      highlights: [{ text: goodMatches[0], evidence: ["abc1234"] }],
      fixes: [],
      internalChanges: [],
      dependencyUpdates: [{ text: goodMatches[1], evidence: ["def5678"] }]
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
      fixes: [{ text: "Githead corrects a visible error.", evidence: ["abc1234"] }],
      internalChanges: [],
      dependencyUpdates: []
    };

    const errors = validateReleaseNotes(document, ["abc1234"]);

    expect(errors).toEqual(expect.arrayContaining([
      expect.stringContaining("lists abc1234 more than once"),
      expect.stringContaining("duplicates another item"),
      expect.stringContaining("unknown commit: missing"),
      expect.stringContaining("contains 9 items. The maximum is 8.")
    ]));
  });

  it("rejects long sentences, implementation jargon, hedging words, and contractions", () => {
    const document = {
      actionRequired: [],
      highlights: [{
        text: "Githead's powerful renderers should provide a very long description that contains far too many words for one clear release note sentence about diff stats in the application.",
        evidence: ["abc1234"]
      }],
      fixes: [],
      internalChanges: [],
      dependencyUpdates: []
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

  it("creates an accurate fallback from user-visible and dependency conventional commits", () => {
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
    expect(body).toContain("## Fixes");
    expect(body).toContain("- This release contains this change: refresh commits on tab open.");
    expect(body).toContain("## Internal changes");
    expect(body).toContain("- This release contains this change: unify background task cancellation.");
    expect(body).toContain("## Dependency updates");
    expect(body).toContain("- Githead updates dependencies to latest releases. ([#45](https://github.com/warheadent/Githead/pull/45))");
    expect(body).not.toContain("coverage");
    expect(body).not.toContain("bump version");
  });
});

describe("generateReleaseNotesBody", () => {
  const repositoryUrl = "https://github.com/warheadent/Githead";
  const payload = { model: "anthropic/claude-haiku-5.5", messages: [{ role: "system", content: "rules" }] };
  const validBody = JSON.stringify({
    actionRequired: [],
    highlights: [{ text: "Githead keeps selected diff text active while syntax colors load.", evidence: ["abc1234"] }],
    fixes: [],
    internalChanges: [],
    dependencyUpdates: []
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
});
