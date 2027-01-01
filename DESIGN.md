# Valryn Studio — Design

How the interface should look and behave, and why. The code shows what each screen does today; this file holds what must stay true when it changes.

## Principles

- The film agent makes and edits most of the film through the API. A person reviews, compares and decides, and makes small edits by hand where a view offers them.
- What a person decides stays a click: favorite, pin a take, download, delete (with its confirmation), cancel a job, settings and connections.
- Media comes first. Scenes and shots are ordered folders, and a folder is its pictures; written details open in a drawer over the page, so the pictures never move.
- No helper text: nothing describes what a control, option or panel does. A control that needs it is renamed or redesigned. Kept: state, errors, empty states and a confirmation's consequences.
- A fact appears once on a screen: a total on its tab, a price beside Send, a provider on its chip.
- A card at rest is its picture, its name and at most two badges: Current, and a review score only when it is under the pass mark. The rest shows on hover or focus, and always on a touch screen.
- Keep progress, failure, cost and connection state visible, and honest: unknown cost reads unavailable, never zero; not measured is a dash, never missing; a check older than a day is grey and says when it was made.
- Say what is happening instead of showing nothing: Loading… rather than an empty project, and a failure's reason with a way to try again.

## Navigation

- One workspace per project. The rail follows the order a film is made: Script, Scenes, Cast & places, Assembly, Library.
- The URL names the place (tab, scene, shot, asset), so links, Back and Forward work.
- Anything that names a scene, shot, reference or file opens it: Go to (`Ctrl K`), Activity, Jobs and the finished-work notice.
- Panes scroll independently; Assembly fits one screen on desktop. The workspace follows changes made on disk.
- Only Refresh uses the circular-arrow icon.

## Editing

- There is no Save button on the script, the look or details (`useAutosaveForm`): a field saves when it is left. Only changed fields are sent, what the agent writes shows in untouched ones, and a refusal keeps the draft with its reason.
- Activity phrases say what a call does, never past tense, since a call may be refused or only queued.
- Bulk mode only adds checkboxes. A tick takes the whole stack, and the confirmation counts the files.
- Storyboards come from generation, so a shot's Storyboard tab has no Upload or Add.
- The Create bar's provider chip changes that bar only. The bar always sends the model it shows, and its price is that model's.
- Export chooses the upscaler and Add detail each time; Settings holds no default for them.

## Assembly

- The person and the film agent change the same `cut.json` through the same ops.
- It opens on Review when there is a whole film, else on the cut. Review lists whole films only, newest first; a render of one scene is left out.
- Notes stay in Review: a note's time, arrow and pin move the film, and only Edit cut leads to the editor. The person's words are plain text; the agent's replies are a darker box headed Agent.
- An unaccepted note carries to the newest film. Accepting is the person's decision, and Check fixes shows the old and new moments side by side. Accept all, for after a watch, takes every fix the film shows, leaves those made after it, and offers Undo in place of a confirmation.
- Adding, removing and accepting a note show at once, and are put back with the reason if refused.
- The preview does not draw the camera finish, and says where it can be seen.
- When films or takes are compared, one clock drives every player and one is heard at a time.
- Editor keys do nothing while a dialog or Review is open.

## Providers and jobs

- Picking a provider that is not set up opens its setup; a refused one leaves the previous provider in place.
- Settings lists only providers that are set up, one connection per kind. Topaz and motion graphics run on this computer and are not providers.
- Modal is asked for its weights only when its Models table is opened. A click on Install there is the consent to its unknown staging cost, and the button's title says so.
- Local is free: Send says Free, and its jobs show no cost. Canceling says that GPU time already running is still billed. Clearing history keeps the budget's spend.

## Visual language

### Colour

- `app/globals.css` owns the tokens. Surfaces are warm neutrals and primary actions are achromatic, so nothing competes with the footage. Colour is state: amber warning, rose failure, emerald only for a live connection. `brass` is the brand's one accent.
- No raw palette colours; plain black and white only over footage.
- Text meets WCAG AA, measured in the browser. `ink-faint` on `surface-2` is the floor (4.6:1), so `2xs` text that must be read uses `ink-dim`.

### Type

- Outfit for interface copy, with the native Chinese font as fallback; JetBrains Mono only for code, paths, IDs, model identifiers and fixed-width numbers. Fonts are local files; nothing is fetched from Google.
- Sizes come from the scale in `tailwind.config.ts`, never an arbitrary one.
- Sentence case; uppercase only for short eyebrows.

### Surfaces and motion

- Borderless cards, hairline dense rows, tabular numerals, 16–20px media radii, pill controls.
- `Tabs` switches views of one thing (Read / Edit, Review / Edit cut), filters a library and picks one of a few settings, so the current choice always shows. A button does something, and never flips its label to say which view is open.
- White fill is for the main action alone. A chosen tab, chip or setting is a lift in grey.
- Dropdowns and checkboxes are plain `<select>` and `<input type="checkbox">`, drawn once in `app/globals.css`. A tooltip is a plain `title`, drawn by `Tooltips`.
- A film plays in `FilmPlayer`, with its controls under the picture.
- Only progress, loading and state changes animate.

## Interface words

- Words live in `config/locales/`, one entry per key, read through `useT()`; components hold no language's text. `en.json` is the key set, and `tests/i18n.test.ts` holds the others to it.
- Prompts, server messages, and model, provider, plugin, project and file names are never translated. Valryn's own media names are stored in English for the film agent and translated only where shown (`components/ui/media-names.ts`).
- Chinese can break between any two characters, so a title, tab or button in a flex row is `whitespace-nowrap`, and headers wrap as whole groups.

## Building views

- Look in `components/ui/` before making a component; extend a shared one rather than copying it.
- Every modal is a `Dialog`. A destructive confirmation puts the action first and Cancel after it, opens with Cancel focused, and names what goes with the item.
- Whole numbers use `IntegerInput`, never `type="number"`.
- Filtering, search and paging are server-side. Pages and totals count stacks, never files, and a stack is never split over two pages. Search ignores case and IDs, and never renumbers.
- A new filter or search keeps the current list until its answer arrives, and a stale response never replaces the active one.
- Load media only near the viewport or playhead, and stop what is covered or closed. Full resolution is for the lightbox only.
- Every card URL carries the file's `modified_ms` (`mediaRequestUrl(path, version)`): the image optimizer caches by URL, and a reused file name would otherwise show the deleted picture.
