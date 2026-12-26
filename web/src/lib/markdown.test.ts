import { describe, expect, it } from "vitest";
import { renderSafeMarkdown } from "./markdown";
import { cn } from "./utils";

describe("renderSafeMarkdown CJK bold handling", () => {
  it("renders bold phrases ending with CJK punctuation followed directly by CJK text", () => {
    const html = renderSafeMarkdown("**默认推荐小米17 Ultra。**它价格明显低");
    expect(html).toContain("<strong>默认推荐小米17 Ultra。</strong>它价格明显低");

    const html2 = renderSafeMarkdown("**注意：8845HS 很小。**如果同配置只差 100~200 元");
    expect(html2).toContain("<strong>注意：8845HS 很小。</strong>如果同配置只差 100~200 元");
  });

  it("does not transform bold-like syntax inside inline code or fenced code blocks", () => {
    const inline = renderSafeMarkdown("示例 `**not bold。**字` 结束");
    expect(inline).toContain("<code>**not bold。**字</code>");
    expect(inline).not.toContain("<strong>");

    const fenced = renderSafeMarkdown("```md\n**not bold。**字\n```");
    expect(fenced).toContain("**not bold。**");
    expect(fenced).toContain("字");
    expect(fenced).not.toContain("<strong>");
  });

  it("preserves Tailwind merge override for rounded-panel with rounded-none", () => {
    expect(cn("rounded-panel border", "rounded-none")).toBe("border rounded-none");
  });
});
