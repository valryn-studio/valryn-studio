import type { MainNavTab } from "./NavigationRail";

const LINKABLE_TABS: MainNavTab[] = ["script", "images", "videos", "characters", "locations", "objects", "scenes", "assembly", "audio"];

/** Where the workspace is, as the URL names it: the tab, then the scene, shot or asset open in it. */
export interface WorkspaceLocation {
  tab: MainNavTab;
  scene: string | null;
  shot: string | null;
  asset: string | null;
}

export function readLocation(search: string): Partial<WorkspaceLocation> {
  const params = new URLSearchParams(search);
  const linkedTab = params.get("tab");
  const tab: MainNavTab | undefined =
    linkedTab && (LINKABLE_TABS as string[]).includes(linkedTab)
      ? (linkedTab as MainNavTab)
      : // The Storyboard and Shots boards became the Scenes drill-down; Storyboards became Images.
        linkedTab === "storyboard" || linkedTab === "shots"
        ? "scenes"
        : linkedTab === "storyboards"
          ? "images"
          : undefined;
  return { tab, scene: params.get("scene"), shot: params.get("shot"), asset: params.get("asset") };
}

export function locationSearch(location: WorkspaceLocation): string {
  const params = new URLSearchParams();
  params.set("tab", location.tab);
  if (location.tab === "scenes" && location.scene) params.set("scene", location.scene);
  if (location.tab === "scenes" && location.shot) params.set("shot", location.shot);
  if ((location.tab === "characters" || location.tab === "locations" || location.tab === "objects") && location.asset)
    params.set("asset", location.asset);
  return `?${params.toString()}`;
}
