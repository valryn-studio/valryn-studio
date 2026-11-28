# Archive media

Real photographs, film and recordings make a film about a real time and place feel true. You find and download them with your own tools; Valryn files each one with a record of where it came from, moves a photo on screen, and lists the credits the film owes.

## Two uses, two rules

**As a reference**: a photo you generate from and never show (a location's still, a period uniform, a street, `references` for `generate_images`). Where it came from matters little: any source works, Google Images, Pexels and Pixabay included. Two things carry into what you generate whatever the source, so leave them out:

- a real, identifiable person's face, unless the brief says the film portrays that person;
- a distinctive protected design: a logo, a famous artwork, a branded product.

**On screen**: the file itself is in the film (a still in the cut, a photo-move, an overlay, archive film or sound). Use only what its licence allows, and record it:

- Public domain, CC0, and "no known restrictions": free to use; no credit needed.
- CC BY and CC BY-SA: free to use with the credit the page asks for.
- Pexels, Pixabay, Unsplash: free to use, no credit; they are modern stock photos, not period ones.
- Wikipedia: only files on Wikimedia Commons, each under its own licence, read on the file's own page. Never an image Wikipedia marks non-free or fair use.
- Google Images is a search, not a source: open the page the image is on and read the licence there.
- Anything else, or a licence you cannot find: not on screen. Use it as a reference, or tell the user.

Never caption or present a generated image as a real photograph.

## Where to look

Library of Congress (loc.gov; read each item's Rights Advisory), the US National Archives (catalog.archives.gov), NASA, Smithsonian Open Access, The Met Open Access, the Rijksmuseum and the Art Institute of Chicago (CC0), NYPL Digital Collections (filter for public domain), Europeana (each item states its rights), Wikimedia Commons, Openverse (filter for CC0 and the Public Domain Mark), and the Prelinger Archives on the Internet Archive for film. Take the largest file the page offers, not a thumbnail or a search result's copy.

## Filing a download

1. Download the file into `.valryn/downloads/` in the project folder.
2. `import_media({project, path, owner?, source: {url, title?, author?, license?, credit?}})`. `url` is the page you took it from. Copy the title, author, licence and credit line as that page states them; leave out what it does not state. `owner` (a character, location or object, by id, folder name or name) files it in that asset's `images/` or `videos/` for a reference still; without it, it goes to `unassigned/`.
3. It lands as `archive-NN` with a sidecar holding `source`, and the download is removed. A TIFF, GIF, BMP, AVIF or HEIC still becomes a JPEG.

## A clip from a video page

For real footage on a page (a keynote, an interview), fetch only the seconds the film needs, never the whole video, and never with your own tools:

1. `probe_url({url})` reads the page without downloading: title, channel, length, upload date and the licence as the page states it. `license: null` means it states none, which is not permission; most uploads are all rights reserved.
2. Tell the user what the licence is and what you want it for. Whether the film may show it is their decision.
3. `import_clip({project, url, start_s, end_s, owner?})` fetches that stretch (5 to 20 s is usual) up to 1080p with its sound and files it as `archive-NN` in `unassigned/videos/`, or the owner's `videos/`, with the page, title, channel, upload date, licence and in and out in its `source`. It can take a few minutes.
4. Lay it over the picture with `add_layer_clip` (`fit: "cover"` fills the frame). A layer is picture only: for its sound, `extract_audio` and add a cue.
5. A news clip usually has the outlet's caption bar or ticker burned into its picture. Crop it off on the layer: with `fit: "cover"`, a strip of fraction `b` of the picture's height at the bottom leaves the frame at `scale` 1/(1 − b) and `y` 0.5 + b × scale / 2 (a bottom 15%: `scale` 1.18, `y` 0.59); a strip at the top, the same `scale` and `y` 0.5 − b × scale / 2. The picture is enlarged by that much, so measure the strip on a `contact_sheet` frame and crop no more than it.

It needs yt-dlp, which the portable release carries; if it is missing the op says what the user can do. A page that was readable and now is not may need a newer yt-dlp: tell the user. It reads public pages only: no sign-in, no live stream, nothing protected.

## Moving a photo

A still photo held on screen looks dead; a slow camera move across it (the Ken Burns effect) gives it life without changing it. Never animate an archive photo with a video model when the point is that it is real: it invents motion and detail.

1. `add_motion_item({project, composition, item: "photo-move", photo, variables})`, in a shot's `motion/<name>/` to make the shot's take, or in `cut/motion/<name>/` for an overlay. `photo` is the project path of the still (`unassigned/images/archive-01.jpg`). It fills the project's frame.
2. The move lasts the block's `data-duration`: set it, and the `index.html` root's, to the shot's length (6 to 10 s suits a photo).
3. `variables`: `move` (`push-in` to the detail the narration names, `pull-out` to reveal the whole, `pan-left`/`pan-right` along a street or crowd, `pan-up`/`pan-down` a building or a figure), `amount` (0.1 to 0.2 for a slow move), `focus_x`/`focus_y` (where a push lands, 0 to 1), `ease` (`smooth` or `linear`), `tone` (`original`, `mono`, `sepia`, `faded`: match `look.md`), `caption` (place and date, such as "Shanghai, 1937"; not the narration) and `fade` (`none`, `in`, `out`, `both`).
4. `check_motion`, `snapshot_motion`, then `render_motion` (`motion` guide). One move per photo; vary the moves across a sequence.

## Credits

`list_credits({project})` lists the imported files the film shows or plays, in the order they first appear: in the cut's picture, on a layer, on a cue, or read by a rendered motion graphic in the cut. Each has its `source`, `credit_required` and a credit `line`. Before the final render:

- Resolve every path in `license_unknown`: read the licence on its page, or take the file out of the film.
- Put the credits the film owes in its end credits or wherever the user wants them, using `lines`.
- `references_only` are files a take was generated from but the film does not show; they need no credit.
