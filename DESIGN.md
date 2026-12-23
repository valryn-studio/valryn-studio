# Valryn Studio — Design

UI contract. [WORKFLOW.md](WORKFLOW.md) owns behavior; [AGENTS.md](AGENTS.md) owns invariants.

## Principles

- The film agent makes and edits most of the film through the API; a person reviews, compares and decides, and makes small edits by hand where a view offers them: the Create bar, uploads, the script and look, asset and shot details, scene and shot order, and the Assembly editor.
- What a person decides stays a click: favorite, pin a take, download, delete (with its confirmation), cancel a job, and the settings and connections.
- Keep progress, failure, cost and connection state visible. Cut redundant labels and clicks without hiding meaningful state. No helper text: no small paragraph or line describes what a control, option or panel does. A control that needs one is renamed or redesigned instead. Kept: state, errors, empty states and a confirmation's consequences.
- A fact appears once on a screen: a library's total on its tab, a price beside Send, a provider on its chip.
- A card at rest is its picture, its name and at most two badges: Current, and a review score only when it is under the pass mark. The rest shows on hover or focus, and always on a touch screen.
- A status is green only while it is current: a check older than a day is grey and says when it was made.
- Scenes and shots are ordered folders. Media stays prominent.

## Layout

### Header

- The studio logo (`Wordmark`, the brand lockup in the app's Outfit, its V's arm in `brass`, the brand's one accent; it also heads the Projects page, and the brand's V tile is the favicon), project breadcrumb, Go to (search icon, `Ctrl K`), Activity, Jobs (list-with-checkmarks icon), then the studio controls (`StudioControls`): provider dropdown (FAL.AI, Local, Modal, RunningHub) and Settings, which holds the language.
- The Projects page header shows Jobs and the same studio controls.
- Only Refresh uses the circular-arrow icon.

### Rail and links

- `NavigationRail`: five entries in the order a film is made, without counts: Script, Scenes, Cast & places, Assembly, Library.
- Cast & places holds Characters, Locations and Objects; Library holds Videos, Images and Audio.
- Their pages are headed by `SectionTabs`: each tab by name with its total, the open one lit.
- An entry opens on the tab last seen in it, and clicking the open one returns to its first page.
- Every project folder opens in this one workspace, starting on Scenes unless the link names another tab.
- The URL names where it is (`?tab=`, then `scene` and `shot` under Scenes, `asset` under a reference tab), so a link opens the same place and Back and Forward step through it.
- Panes scroll independently.
- The workspace reloads when the folder changes on disk.

### Loading and missing projects

- Until the project answers, the views stay covered with Loading…, never an empty project.
- An unknown project says Project not found with Back to Projects; a folder that cannot be read says why, with Try again.

### Go to

- `CommandPalette`, Ctrl+K or Cmd+K, even while typing: one field over every tab, scene, shot (`S02 · Shot 03` with its description and scene) and reference; every word typed must appear, ↑/↓ choose, Enter opens, Escape closes; the first 60 matches show.

### Activity

- `ActivityPanel`: what the film agent changed in this project, newest first, from `list_activity` (every call kept), under a heading per day (Today, Yesterday, the date) and then under the shot, scene or reference each call was about, with its picture.
- A row has a monochrome icon, what the call does as a short phrase (`activity.op.<op>`; never past tense, since a call may be refused or only queued) with the op and caller on hover, what else it named beneath (a file's basename with the whole path on hover, or a count), Refused with the code in amber, and the time at the right.
- A run of the same call on one subject in a day is one row with a ×n pill; a dry run or plan wears a Check only chip.
- `Chips` filter it, before runs collapse: Changes (edits and renders, the default), Edits, Renders, Checks (looks, previews, feedback, dry runs), Refused.
- A row opens Assembly (work on the cut and its films), the shot, scene or reference it names or that holds its file, else the file's library, and shows an arrow on hover.
- `activity-ops.ts` holds each op's icon, filter and place.
- The header names the newest caller that sent its own name.
- It reads again when the folder changes or a job is queued.

### Finished-work notice

- When this project's jobs finish, one notice (`JobNotice`) at the bottom right says what finished, or how many and how many failed, with Open for where the newest landed, or Jobs when one failed; it leaves after nine seconds unless pointed at.

### Script

- The script and the Look (`look.md`) beside it (stacked below `xl`), read again when the window regains focus.
- Each reads as a formatted page (`Markdown`: `base` text in a 75-character column) and opens as plain text on a click or Edit; Read and Save go back, and an empty one opens as text.
- A script line that opens with a shot's folder number (`1.5`) is a row with its storyboard, length and take count that opens the shot.
- A take count counts stacks: a face fix, upscale or V2V of one of the shot's takes counts with that take, as the Videos grid stacks it.

### Scenes

- A scene card shows its shots' current takes as a poster (hover loads and plays them in order), else its first storyboard, whole at 16:9 with nothing over it, and its cast and location as small round `Faces`; while any shot has no take, a thin bar along its foot fills with the share that do and a line counts them (`2/5 with takes`), and a finished scene shows neither.
- Scenes are one whole grid (acts are reordered by dragging across it) with the libraries' Large or Small cards.
- A shot card shows its current take, else its opening storyboard (favorite, else newest).
- Card menus hold Delete only.

### Page headers

- A library or folder header is one row: title or section tabs, filter, search, then its actions as an icon with its name (`HeaderAction`: Compare, Bulk mode, Add, Upload), the icon alone under 1400px.
- A long folder name is cut short first, the scene's before the shot's, and a narrow window shows the shot's alone; the row wraps only in a window too narrow for its controls.

### Folders and their details

- Asset, scene and shot folders are their pictures.
- The written details (name, description; a character's voice with play; a shot's name, action, speaker and line, framing, movement) open from an info icon beside the title (`DetailsPanel`) in a drawer on the right, over the page, so the pictures never move.
- There is no Save button (`useAutosaveForm`): a field saves when it is left, chosen or Enter is pressed, and when the drawer or page closes; only changed fields are sent, an untouched one follows what the agent writes, a blank name returns to the saved one, and a refusal keeps the draft with its reason and turns the icon red.
- The browser asks before closing the window on an unsaved field.
- A scene's cast and location are one row of `Faces` that open each reference.

### Bulk mode

- Bulk mode only adds checkboxes: stacks stay closed and a tick takes the whole stack, so Delete and Remove act on every version and the confirmation counts the files.
- One version alone is deleted from its card's menu or the lightbox.

### Shot folders

- A shot folder has one breadcrumb (`Scene 01: <Name> - Shot 01: <Name>`) and three tabs without counts: Storyboard, Audio, Videos; it opens on Videos when it has a take.
- Its Storyboard tab has no Upload or Add: storyboards come from generation.
- Arrows beside the breadcrumb step to the shot before or after in the film, across scenes.
- Its current take wears a white Current chip and outline.
- With two stacks or more, Compare plays them side by side (`TakeCompare`), each stack by its newest version:
  - The current take and the newest other, or the stacks ticked in Bulk mode, up to four, chosen from a strip below.
  - One stack ticked alone plays its own versions.
  - One clock drives every player (Space, ← → a frame, Shift a second, a scrubber, Loop), a shorter take holds its last frame, one take is heard at a time (its speaker, or 1–4), and each has the pin heart.
- Shot cards show a stack of reference thumbnails, with a placeholder for a missing one.

### Cards

- A reviewed still or take's card shows its review score as a chip, top left: in amber and always under the pass mark, on hover when it passed.
- An audio card's picture is its file's own waveform (`CardWaveform`).
- A media card's menu and lightbox offer Download and Delete; its favorite toggle favorites a still or sound and pins a shot's take.

### Lightbox

- `MediaLightbox` inspects every media kind: media left; right, Details, Frames (video), References, the read-only Prompt with copy, and last the film agent's Review when it wrote one (score with Passed or Under the pass mark in amber, the parts, blocker, time and its note), read from the generation record (`GET /api/projects/<id>/media/<mediaId>`).
- Details: source, provider/model, resolution, duration, seed, cost (measured, estimated or unavailable), created, request id (copy), file.
- A gone reference shows Missing, a changed one Changed.
- Uploads hide Frames, References and Prompt.
- A frame or reference opens read-only in place (Back or Escape returns). ← → step through the list it was opened from; a shot's takes also show as a strip of thumbnails under the media (current marked, review score), each opening on a click.
- F is the favorite heart and Space plays or pauses.
- A take with neighbours in the film has In context (or K): the shot before's last two seconds, the take, then the shot after's first two, each shot's current take, loaded ahead so a cut never shows black, looping.
- The action dock (favorite, ⋯) sits below the media.
- A take or still with versions (face fix, upscale, cutout, V2V, edit) opens on History: one card per version, indented under the version it was made from with a From line naming it, a matching thumbnail strip in the header without a scrollbar, both scrolled to the version shown, and Delete stack.

### Jobs in progress

- Jobs in progress show as generating cards in their library, each with Cancel, the provider and model it was queued with, and how long it has run (its prompt only on hover).

### Create bar

- The Create bar names the provider once, on its own chip (it changes this bar only), and states what Send costs once, beside Send, in every mode: Free on Local, Modal's or RunningHub's forecast from measured jobs, FAL's published price, else unavailable.
- The model chip is a dropdown whenever there is more than one model to pick:
  - Off FAL, video and stills list each built-in model's Turbo build right after it, then the provider's plugins.
  - Speech lists the provider's TTS, Breeze TTS 2 and Drama 3, and voices the provider's TTS and Breeze TTS 2 (each on any ComfyUI provider; Drama 3 designs no voice).
  - Music on Local and Modal lists ACE Music Flash and YuE2 (marked Non-commercial), and FAL names Lyria 3.5.
- Music, stills and video start on the project's own models (Settings › Project) and the bar always sends the one it shows.
- The chip and the price are those of the picked entry.

## Assembly

`components/workspace/editor/`, one screen without page scroll on desktop. It shows and edits the cut beside the film agent: both change the same `cut.json` through the cut's ops.

### Editor header

- Title, length in minutes and seconds as the ruler counts it (in frames on hover), and scenes kept of all, each scene counted once however often the cut returns to it.

### Player

- Preview plays the cut live at the film's aspect (shots, dissolves, layers, cues at mixed levels, burned subtitles), drawn through the grade's LUT with Compare (left half ungraded) when graded; it does not draw the camera finish, which the Inspector shows as tiles of one frame's middle at 1:1 (the chosen one larger, under a note saying where it shows).
- Last render plays the newest export, named beneath, or "none".
- Transport: back a frame, a filled play or pause, forward a frame.

### Drafts

- Drafts, in the header, replaces the editor with the films in `exports/`: the list (newest first, up to four checked for Compare), the film with its subtitles switched on or off (disabled when burned in), and its notes, which are pins under the film and rows beside it.
- The moment under the playhead and each note name their cut item; Open in the cut returns to the editor with that item selected.
- The editor keeps its place behind it and its keys do nothing.

### Languages

- A film in more than one language has a version select beside Preview; the timeline, the Captions tab and subtitle and speech edits follow the version viewed, and the Inspector gives a cue every language or one.
- Captions lists the film's languages to add or remove.
- Export offers one version, all as a file each, or all as one file with tracks (a zip is one version; a share copy is never tracks).

### Sizes

- A bar between the player row and the timeline drags (or ↑/↓ when focused) to share the height, from a quarter to 70% for the player, remembered per browser.

### Playhead and marks

- The timeline's readout is the playhead in minutes:seconds:frames; a click types a time to go to (frames, or seconds as `1:23.4`).
- Marks In and Out show with Loop (or Shift+L), which plays the marked stretch over and over, beside Delete marked.

### Timeline

- A ruler with scene bands, each naming its number and scene where that fits, its number where only that fits, else nothing; Graphics and Overlay (Graphics on top), Picture (filmstrips, labelled where a clip is wide enough, always in its title; the track grows up to 90px to fill a tall timeline), Sound (each take's sound under its picture, dimmed when muted), Dialogue and Effects, Narration, Music (waveform clips with notes; overlapping clips stack in lanes), Subtitles (one block per line, warning outline on an issue).
- Picture is always there; every other track shows once it holds something, and Graphics, Overlay, Narration and Music also while media is dragged from the bin, to drop it on.
- The bin shows takes and stills as a two-column grid of pictures, sounds as rows; + adds one at the playhead.
- A click or drag on the ruler or a track seeks; a scene band seeks to its start.
- Zoom on the right of the bar above it and with Ctrl or Cmd and the wheel.
- Tracks are monochrome tokens.

### Keys

- Space play; J back a second, K pause, L play; ←/→ a frame (Shift a second); Home/End; I/O mark, Shift+L loop the marks; +/- zoom.
- None of them act while a dialog is open.

## Projects home

- Projects are one grid of cards: cover, name, scenes and characters; a card names its style only when it is not the default Cinematic, and shows its folder path, the date the list is sorted by, Edit and Remove on hover.
- From seven projects, `SearchField` searches name and folder, and Recent, Name, Created `Chips` sort.
- Every card reads `list_projects`' glance from folder listings alone, never a scan: the cover is the newest film in `exports/` (a small frame a quarter of the way in, `?cover=1`) or the first character's favorite still, and loads as it nears the screen.
- New project: parent path, name, aspect ratio, quality, style, reference settings, narrator.
- Open project opens the OS folder picker directly (Windows: centered at 85% of the work area, resizable, Unicode-safe) and validates `valryn.json`.
- Remove project unregisters and keeps the files.
- Card captions and form labels use the interface font; only folder paths and fixed-width values (aspect, resolution) are mono.

## Shared components

### Reused components

- Reuse `ImagesView`, `VideosView`, `AudioView`, `MediaCard`, `MediaStack`, `MediaLightbox`, `FilterTabs`, `ActionError`, `useMediaActions()` (delete, remove, rename, favorite), `useMediaUpload()`, `MediaPager` with `useLibraryPage()`, `FileDrop` (`useFileDrop()`, `FileDropOverlay`), `useDismiss()`, `mediaGrid()` (200px columns for 9:16, `MEDIA_GRID`'s 320px otherwise; small cards 120px and 180px), `frameClass()`, `SearchField`, `IntegerInput` (whole numbers without spinner arrows; never `type="number"`), `matchesQuery()` and shared bulk selection (for Delete).
- Numbering derives from order indices.

### Libraries and paging

- Filtering and search are server-side.
- The Images, Videos and Audio libraries show one numbered page at a time: `MediaPager`, a bar fixed above the grid, shows the pages (first, last and two either side of the current one) and Large or Small cards (remembered per browser; a page holds 24 large or 60 small).
- Pages and totals count stacks (`src/media/stacks.ts`), so a stack is never split over two pages and a total is the number of cards; a search that finds one version brings its stack.
- The total stands on the library's own tab; no filter repeats it.
- A new filter, search or card size returns to page one, a new page scrolls the grid to its top, and in-progress jobs show on page one only.
- Audio cards name their kind and length.
- The editor's bin pages the same way, 100 at a time, without card sizes; focused folders are unpaged.
- The Assembly timeline fetches and draws filmstrips, waveforms and still previews only for clips in view and one view's width either side.
- Cache keys include project, type and scope; stale responses never replace the active scope.

### Search

- Search is trimmed, case-insensitive, excludes IDs, clears with Escape, never renumbers.

### Voice picker

- The voice picker (New project's narrator) only chooses: Language, Sex and Age chips and a name/role search, then This project and Stock voices, each with play and Use.

### Interface words

- Interface words live in `config/locales/<language>.json` (English and Chinese), one entry per key; components name keys through `useT()` (`t()` in helpers) and hold no language's text, so every language shares one code path.
- `en.json` is the key set the code is typed against; `tests/i18n.test.ts` holds the others to its keys and placeholders.
- The language is a per-browser choice at the top of Settings (`LanguageChoice`).
- Prompt text, model, provider, plugin, project and file names, and server messages stay as they are.
- Valryn's own media names ("S14 · Shot 01 · Opening frame 02") and the built-in look names are stored in English for the film agent and translated only where they are shown (`components/ui/media-names.ts`); the rename field edits the stored name, a name the user wrote stays theirs, and a library search matches the stored name.
- Chinese can break between any two characters, so a title, tab or button in a flex row is `whitespace-nowrap`, and a library header wraps as whole groups, the search and buttons moving to a second line when the tabs fill the first.

### Dialogs

- Every modal is a `Dialog` (`components/ui/Dialog.tsx`): named, focus trapped and returned, Escape closes; destructive confirmations put the action first and Cancel after it, and open with Cancel focused.
- A scene's delete confirmation names what goes with it.

## Compute and status

### Provider rows

- Availability (Available, Last checked when that was over a day ago, Not tested, Not set up, Unavailable with reason), spend, balance.
- Picking one calls `set_provider`: Not set up opens Settings on Providers with that provider ready to add instead, and a refusal (Unavailable) shows in the menu while the previous provider stays.

### Settings

- Providers, Agents, and Project while a project is open: first its models (`ProjectModels`: Music, ACE Music Flash or YuE2; Stills, Qwen Image 2.1 or its Turbo; Video, MiniMax H3 or its Turbo; `Chips` rows saved the moment one is picked, to `valryn.json`), then its budget (its cap, $50 for a newly registered project, typed as a plain number after a $ sign with no spinner arrows, spend since the budget started, queued estimates; Set or Save, Reset, Remove).
- Settings opens on Providers.
- There is one connection per provider kind.
- Providers lists only the ones set up (`ProvidersPanel`), in `listProviders` order, in two groups, each under its own small heading and shown only when it has a row: ComfyUI providers (`COMFY_PROVIDERS`: Local, Modal, RunningHub), which run ComfyUI graphs, and API providers (FAL), which serve hosted models; rows are hairline: status dot, name, a Default chip on the selected one, where it runs (cloud and how it bills, Modal's workspace, or ComfyUI's host), and its one status (Connected · checked, Last checked in grey once that is over a day old, Not tested, Failed · reason).
- Add provider, at the top right while any kind is not set up, offers just those kinds; picking one lists it and opens its panel ready to connect, with Cancel.
- One row is open at a time, the default one when Settings opens on no provider, and every row opens to the same panel (`ProviderDetail`): how it connects (an API key for FAL and RunningHub, sign-in for Modal with its workspace and proxy token id, an address for Local with the bundled ComfyUI under it), then one free Test connection and Make default (`set_provider`) once something is saved, then Jobs running at once (FAL, Modal, RunningHub), then Models on Local and Modal, an inset box with a layers icon and a Show or Hide toggle so it never reads as another provider row, closed until opened so Modal is asked only on request, opening to that provider's own Models table (below), then Remove provider, which asks once and calls `remove_connection`.
- Save appears only once a key or address differs from what is saved.
- Settings sets no upscaler default: Export chooses the upscaler and Add detail for each export, starting at Auto without detail.
- Under the list, On this computer holds Topaz Video (Proteus downloaded, app open, Test Topaz) and Motion graphics: Chrome workers, a number from one to this computer's threads (default half); neither is a provider.

### Models

- Models is a table in each provider panel whose weights Valryn checks (Local, Modal; RunningHub brings its own), the same table for both with one column of marks for that provider.
- It lists only the models that provider runs: Drama 3 is its W4A8 build on Local and the FP8 one on Modal, so each table shows one.
- Its header is one line: the installed size of the packages it lists over the size column, over a blank marks column.
- ComfyUI comes first, with Local's models folder and Change under it and its install cell reading Your own, greyed, when Local's folder is not the bundled ComfyUI's.
  - Then the categories from `config/models.json` (Video, Images, Speech, Music & sound, Finishing), open by default, each with its size and a per-connection mark (a check when all its models are installed, else installed/total).
  - Under each, its models by name.
- Finishing ends with RTX Video Super Resolution, a custom node with no weights, marked by that node's presence.
- Rows are hairline: package name, `required` where it applies, size (GiB to one decimal, whole MiB under 1 GiB), then a cell per connection.
- A cell shows a check for installed, `Install` for missing where Valryn can download, a percentage (or weights landed, on Modal) while installing, a dash for not measured, because a Volume or ComfyUI that did not answer is not an empty one, and `No nodes` for a pack whose custom nodes the connection's image does not pin (its title names them); every GPU pack runs on Local and Modal, so it appears only for a cloud image that lacks a node.
- Whisper transcripts, DeepFilterNet clean-up and Face finishing are installed on this computer for Valryn itself, so each one's cell reads the same in every column; `Install` in any of them downloads it here whichever connection is selected (its title says so), and it needs no models folder.
- Under ComfyUI, each connection's engine (`list_model_packs`' `runtime`): its ComfyUI version, marked measured (Local, asked live) or at last boot with the time (Modal's boot record), else version unavailable, beside the pinned build (the bundled release, or Modal's deployed commit).
- Custom nodes are listed only with the model that needs them, matched by repository or by its folder with any `ComfyUI-` prefix dropped; a node no model needs is not listed.
- Clicking `Install` downloads that package to that connection; the package brings what it requires.
- On Modal the click is the consent to staging's CPU time, whose cost is unknown until it runs, and the button's title says so.
- While something installs the table follows it: a local folder every 1.5 s, a Modal staging every 30 s, never two requests to one connection at once.
- A row opens to one line per item in the table's columns, no description: first its custom nodes, then its weights (a folder, a custom node or the portable build by its folder), each name in mono linking to its source with its folder and licence as its tooltip, then its size and a presence mark per connection.
- A local connection with no folder is measured from what its ComfyUI lists, wherever it runs, but has nowhere to install, and says so under the table and offers its folder picker; its files stay listed so they can be installed by hand.
- A local connection with a folder shows it under the table with `Change`.
- Stop appears only while something is downloading and keeps the part files; a download of either host package has its own line, `N downloading to this computer`, with its Stop.
- Agents shows a copyable film prompt with the local API URL pointing the agent to AGENTS.md.

### Jobs

- One list of queued, running and finished jobs, 25 a page; a project's Jobs lists that project, the Projects page's lists every project.
- System filters stand beside the title, each with today's cost; changing one returns to page one.
- A row is a picture (of the shot, scene or reference the job writes into, or of the project), its name as a link that opens it over the kind of job, Status (Queued, %, Done, Failed, Canceled), how long it took and its cost (calculation on hover; no `~`; blank on Local, which is free).
- Headings are for screen readers only.
- A click opens the rest under the row: the error, start, end, system, resolution, length, request ID (copy) and job ID.
- A run of warm-ups, or of idles, on one system is one row with ×n, its cost and time theirs together.
- Cancel per row; Cancel all (n) confirms that running GPU time is still billed.
- Clear history removes finished jobs and their cost records (this project's, or all) after confirming; a job still being canceled at its provider stays, and the session budget keeps what the cleared jobs spent.
- Row costs are to a tenth of a cent, filter totals to the cent; unknown paid cost is unavailable, a paid job without a cost event shows a dash with an explanation.

## Visual language

### Colour

- `app/globals.css` owns tokens: warm neutral surfaces, achromatic primary actions, amber warnings, rose failures (`fail` on dark, `fail-ink` on white menus), the `menu` set, emerald `health` for compute only.
- Tokens keep RGB channels for Tailwind opacity.
- No raw palette colours; plain black and white only over footage.

### Type

- Outfit for interface copy (native Chinese UI font fallback); JetBrains Mono only for code, paths, IDs, model identifiers and fixed-width numbers.
- Text sizes come from the scale in `tailwind.config.ts` only (`2xs` captions and chips, `xs` secondary, `sm` body, `base` dialog titles, `lg` panel titles, `2xl` page titles), never an arbitrary size; semantic colour only on the affected status.
- Sentence case; uppercase only for short eyebrows.

### Surfaces and motion

- Borderless cards, hairline dense rows, tabular numerals, 16–20px media radii, pill controls.
- Only progress and state changes animate; a picture still loading pulses in place of the frame until it lands (`MediaCard`).
- Actions over media use white/black contrast; measure contrast in the browser.
- `ink-faint` on `surface-2` is 4.6:1, the floor, so `2xs` text that must be read uses `ink-dim` (6:1 or more).

### Previews

- Previews mount when they near the viewport and stay mounted.
  - Cards draw stills through next/image from the original, which sizes them to the screen, and every card URL carries the file's `modified_ms` (`mediaRequestUrl(path, version)`), because the image optimizer caches by URL and a take saved under a freed name would otherwise show the deleted one.
  - Small plain images (reference chips, cast and location icons) use the server's preview (`stillPreviewUrl`).
  - Videos show posters until hover.
  - Full resolution only in the lightbox.
- Long asset lists mount 48 cards at a time as you scroll.
- A new search or filter keeps the current list until its answer arrives; searches are debounced.
