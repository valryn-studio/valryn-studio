import { describe, expect, it } from "vitest";
import { groupStacks, stackPage } from "../src/media/stacks";
import { searchTakeChains } from "../components/sequence/take-chains";

/*
  A take and the versions made from it are one card, so the libraries page and
  count cards. A page cut through a stack once showed the same take on two
  pages and a total no one could count on screen.
*/
const row = (id: string, parent: string | null = null) => ({ id, parent });
const parentOf = (item: { parent: string | null }) => item.parent;
const ids = (stacks: Array<Array<{ id: string }>>) => stacks.map((stack) => stack.map((item) => item.id));

describe("stacks", () => {
  it("hold a file and every version made from it, where the newest of them stands", () => {
    expect(ids(groupStacks([row("fix-2", "fix"), row("b"), row("fix", "a"), row("a")], parentOf))).toEqual([["fix-2", "fix", "a"], ["b"]]);
  });

  it("start again at a version whose source is not in the list, and survive a loop of sources", () => {
    expect(ids(groupStacks([row("orphan", "gone"), row("a")], parentOf))).toEqual([["orphan"], ["a"]]);
    expect(ids(groupStacks([row("x", "y"), row("y", "x"), row("z", "x")], parentOf))).toEqual([["x", "y", "z"]]);
  });

  it("page whole: a limit counts stacks, and the total is the number of cards", () => {
    const rows = [row("a2", "a"), row("a"), row("b"), row("c2", "c"), row("c")];
    const all = () => true;
    expect(stackPage(rows, parentOf, all, 2, 0)).toEqual({ items: [rows[0], rows[1], rows[2]], total: 3 });
    expect(stackPage(rows, parentOf, all, 2, 2)).toEqual({ items: [rows[3], rows[4]], total: 3 });
  });

  it("come whole from a search that finds one version", () => {
    const rows = [row("a2", "a"), row("a"), row("b")];
    expect(stackPage(rows, parentOf, (item) => item.id === "a", 10, 0)).toEqual({ items: [rows[0], rows[1]], total: 1 });
    const media = rows.map((item) => ({ id: item.id, name: item.id, parent_generation_id: item.parent, created_at: "2026-01-01" }));
    const found = searchTakeChains(media as never[], (item: any) => item.id === "a");
    expect(found).toHaveLength(1);
    expect(searchTakeChains(media as never[], () => true)).toHaveLength(2);
  });
});
