import type { PlacedSpec } from "@shared/work";
import { expect, it } from "vitest";
import { withToolsNow } from "./placedSpecs";

/**
 * The supervisor refreshes its own tools. Search, pictures, videos and the
 * guide command follow the instructions kept on a reopen (docs/helper.md).
 * A reviewer whose instructions named the cards guide lost it on restart.
 */
const NAMES = [
  "report",
  "note_progress",
  "file_followup",
  "web_search",
  "generate_image",
  "generate_video",
  "guide",
];
const BESIDE = new Set(["web_search", "generate_image", "generate_video", "guide"]);

const SUBSETS = Array.from({ length: 2 ** NAMES.length }, (_, mask) =>
  NAMES.filter((_, bit) => mask & (1 << bit)),
);

// INF-14677's goal: a reopen of the app never drops the picture tool and
// brings it back, so no Claude crewmate starts over for that alone. Bounded
// check over every pair of tool sets drawn from seven names, and no reading
// now: a conversation reopened there keeps exactly the served-beside tools it
// opened with and takes every other tool from what its crewmate binds now.
it("keeps the served-beside tools a conversation opened with and takes the rest from now", () => {
  let cases = 0;
  for (const opened of SUBSETS) {
    const spec: PlacedSpec = {
      binding: { backend: "pi" },
      thinking: { level: "medium" },
      appCommands: true,
      tools: opened,
      instructions: "Draw the app icon.",
    };
    expect(withToolsNow(spec, undefined)).toBe(spec);
    cases += 1;
    for (const now of SUBSETS) {
      const { tools } = withToolsNow(spec, now);
      const want = NAMES.filter((name) => (BESIDE.has(name) ? opened : now).includes(name));
      expect(tools.toSorted(), `opened ${opened} now ${now}`).toEqual(want.toSorted());
      cases += 1;
    }
  }
  expect(cases).toBe(128 + 128 * 128);
});
