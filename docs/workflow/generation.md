# Generation

What each generation op makes, from which inputs, and where it lands.

## Calls

- Each paid op plans every item as queued, skipped, waiting or failed, prices the queued ones, and enqueues through `intake.ts`. `max_usd` refuses the whole call when its estimate is higher.
- Existing output and queued work are skipped, and one generation call runs per project at a time, so a call sent twice never pays twice.
- Weights are checked before anything is queued (`models/required.ts`). A measured absence refuses the whole call with `missing_models`; a connection that cannot be measured is left to dispatch. FAL and RunningHub need no check.
- A given prompt is sent byte-for-byte; without one Valryn drafts it and returns it.
- `quality: draft | final` renders at that preset without changing the project. Drafts never pin.
- Graphs are built and validated before they are queued. A job stores its prompt, conditioning, settings, routing and reference hashes, and fails if a reference is missing or changed.
- Too many references are refused, never trimmed.

## Stills and storyboards

- A character gets a 16:9 sheet: a front head close-up on the left half, full-body front and back on the right. An object is a single view on a plain backdrop; a location keeps its environment.
- A whole-asset reference sends the favorite still, else the newest.
- An opening frame uses the cast's stills (refused without one) or `references`; a closing frame is drawn from the opening one.

## Takes

- A take uses its shot's conditioning, else the cast's favorite stills. A missing file reports the shot as waiting.
- Frames are used only by Frames shots; a frame given to a References shot is sent first as a reference. Asset stills are labelled before other files, in listed order.
- A take is its shot's whole seconds, 2 to 15; a plugin refuses lengths outside its own range. H3 renders on its own 17k+5 frame grid, and the worker cuts the file back.
- Video tiers are the project's (`VIDEO_QUALITIES`). One the provider's model does not render is refused, never rendered at another size; anything larger is an upscale.
- Music is generated separately: a drafted H3 prompt asks for none unless the shot authors it.
- On Local, Modal and RunningHub the shot's current speech guides the take and may lengthen it, never shorten it. It must match the shot's line and voice; an excerpt needs no match. A workflow plugin renders without it and says so, unless the call names the speech and the plugin sends audio.
