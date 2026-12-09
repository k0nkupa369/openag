import { describe, expect, test } from "vitest";
import { fillTemplatePrompt } from "./automation-templates.js";

describe("fillTemplatePrompt", () => {
  test("fills in one pass, leaves an empty required marker, drops an empty optional one, ignores prototype keys", () => {
    expect(fillTemplatePrompt("A {{a}} B {{b}}", { a: " x {{b}} " })).toBe("A x {{b}} B {{b}}");
    expect(fillTemplatePrompt("Note: {{extra}}", {}, ["extra"])).toBe("Note: ");
    expect(fillTemplatePrompt("{{constructor}}", {})).toBe("{{constructor}}");
    expect(fillTemplatePrompt("cost $&{{a}}", { a: "$1" })).toBe("cost $&$1");
  });
});
