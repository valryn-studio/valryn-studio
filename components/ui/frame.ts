/**
 * The project's frame, as a Tailwind aspect class.
 *
 * Every card that shows media takes the shape the film is being delivered in —
 * a 16:9 project gets widescreen cards, a 9:16 project gets tall ones. That is
 * what makes a grid read as one library rather than a ransom note of mixed
 * shapes, and it is also the only honest preview: a reference is judged by how
 * it will sit in the frame it is going into.
 *
 * Several grids used to hardcode 3/4 or 4/3, which belonged to neither aspect
 * the app supports and cropped every thumbnail to a shape nothing renders at.
 * There is one answer to "what shape is a card", and this is it.
 */
export function frameClass(aspectRatio?: string): string {
  return aspectRatio === "9:16" ? "aspect-[9/16]" : "aspect-video";
}


/**
 * One grid for every wall of thumbnails in the app.
 *
 * Media, assets and production all show the same object — a rectangle in the
 * project's frame with a label on it — so they get the same card width and the
 * same gutter. Six libraries that each picked their own breakpoint ladder meant
 * a portrait was 200px wide on one screen and 340px on the next, and the app
 * read as six apps.
 *
 * `auto-fill` rather than a breakpoint ladder: the column count then follows the
 * space actually available, which is the only thing that ever determined the
 * right answer. 320px is the floor at which a face can be judged rather than
 * merely identified in a widescreen card. A portrait card is as tall at 200px
 * wide as a widescreen one is at 560px, so a 9:16 project takes 200px: at 320px
 * one portrait filled the screen and a scene of shots was a long scroll.
 */
export const MEDIA_GRID = "grid grid-cols-[repeat(auto-fill,minmax(320px,1fr))] gap-5";

/**
 * The grid for cards in the project's frame: portrait projects get narrower
 * columns. `small` is the libraries' dense size, about twice as many across,
 * for finding a file among hundreds rather than judging one.
 */
export function mediaGrid(aspectRatio?: string, size: "large" | "small" = "large"): string {
  if (size === "small") return aspectRatio === "9:16" ? "grid grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-3" : "grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-3";
  return aspectRatio === "9:16" ? "grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-4" : MEDIA_GRID;
}
