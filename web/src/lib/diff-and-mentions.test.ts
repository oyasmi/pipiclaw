import { describe, expect, it } from "vitest";
import { selectHighestPriorityCommit } from "@/lib/chat-scroll-flows";
import { parseInlineUnifiedDiff, parseLegacyNumberedDiff, stripAnsi } from "@/lib/diff-parse";
import { renderSafeMarkdown } from "@/lib/markdown";
import { addChipIfAbsent, consumeSubmittedChips, formatPromptWithFileChips } from "@/lib/prompt-chips";
import { detectPromptCompletion, removeTriggerRange } from "@/lib/prompt-completions";

describe("inline edit diff and ANSI stripping", () => {
  it("strips ANSI color sequences without corrupting plain text", () => {
    const raw = "\u001b[32mPASS\u001b[0m src/app.test.ts\n\u001b]0;title\u0007done";
    expect(stripAnsi(raw)).toBe("PASS src/app.test.ts\ndone");
  });

  it("parses unified patches and legacy numbered edit diffs", () => {
    const unified = `--- a/src/foo.ts\n+++ b/src/foo.ts\n@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;\n const b = 3;`;
    const patch = parseInlineUnifiedDiff(unified, "src/foo.ts");
    expect(patch).not.toBeNull();
    expect(patch?.additions).toBe(1);
    expect(patch?.deletions).toBe(1);
    expect(patch?.hunks[0]?.lines).toHaveLength(3);

    const legacy = `Successfully replaced text in a.ts.\n\n-10 old\n+10 new\n 11 keep`;
    const parsedLegacy = parseLegacyNumberedDiff(legacy, "a.ts");
    expect(parsedLegacy?.additions).toBe(1);
    expect(parsedLegacy?.deletions).toBe(1);
  });
});

describe("prompt completion triggers and immutable file chips", () => {
  it('detects slash, @ tracked, @" quoted, !@ all, and @ space triggers', () => {
    expect(detectPromptCompletion("/stat", 5)).toEqual({ kind: "slash", start: 0, end: 5, query: "stat" });
    expect(detectPromptCompletion("check @src/a", 12)).toEqual({
      kind: "file",
      mode: "tracked",
      start: 6,
      end: 12,
      query: "src/a",
      quoted: false,
    });
    expect(detectPromptCompletion('read @"my file', 14)).toEqual({
      kind: "file",
      mode: "tracked",
      start: 5,
      end: 14,
      query: "my file",
      quoted: true,
    });
    expect(detectPromptCompletion("look !@dist", 11)).toEqual({
      kind: "file",
      mode: "all",
      start: 5,
      end: 11,
      query: "dist",
      quoted: false,
    });
    expect(detectPromptCompletion("open @ log", 10)).toEqual({
      kind: "file",
      mode: "all",
      start: 5,
      end: 10,
      query: "log",
      quoted: false,
    });
    const removed = removeTriggerRange("check @src/a now", detectPromptCompletion("check @src/a now", 12)!);
    expect(removed.text).toBe("check  now");
  });

  it("consumes submitted chips by object identity without dropping newly added chips", () => {
    const initial = addChipIfAbsent(addChipIfAbsent([], "src/a.ts"), "src/b.ts");
    const snapshot = [...initial];
    const withNew = addChipIfAbsent(initial, "src/c.ts");
    const remaining = consumeSubmittedChips(withNew, snapshot);
    expect(remaining.map((c) => c.path)).toEqual(["src/c.ts"]);
    expect(formatPromptWithFileChips("fix bug", snapshot)).toBe("@src/a.ts @src/b.ts\nfix bug");
  });
});

describe("chat scroll flows and markdown workspace links", () => {
  it("prioritizes restoration > prepend > follow > layout", () => {
    expect(
      selectHighestPriorityCommit({
        restoration: { anchorId: "m1", offsetPx: 12 },
        prependPrevHeight: 500,
        followBottom: true,
        layoutDirty: true,
      }),
    ).toBe("restoration");
    expect(
      selectHighestPriorityCommit({
        restoration: null,
        prependPrevHeight: 500,
        followBottom: true,
        layoutDirty: true,
      }),
    ).toBe("prepend");
    expect(
      selectHighestPriorityCommit({
        restoration: null,
        prependPrevHeight: null,
        followBottom: true,
        layoutDirty: true,
      }),
    ).toBe("follow");
    expect(
      selectHighestPriorityCommit({
        restoration: null,
        prependPrevHeight: null,
        followBottom: false,
        layoutDirty: true,
      }),
    ).toBe("layout");
  });

  it("marks relative and file://./ links with data-workspace-path and strips raw file:// href", () => {
    const html = renderSafeMarkdown("[app](src/app.ts) [rel](file://./docs/a.md) [abs](file:///etc/passwd)");
    expect(html).toContain('data-workspace-path="src/app.ts"');
    expect(html).toContain('data-workspace-path="docs/a.md"');
    expect(html).not.toContain('href="file://');
    expect(html).not.toContain('data-workspace-path="/etc/passwd"');
  });
});
