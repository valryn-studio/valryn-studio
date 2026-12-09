/*
  Surface: put flat content onto a surface in a photo, in perspective.
  Served at /_valryn/surface.js. A page, a chart, a clip or a screen layout is
  laid out flat at its own size, then mapped onto four points of the photo:
  the surface's corners, [top-left, top-right, bottom-right, bottom-left],
  in the composition's pixels. snap_corners measures those corners on the
  photo in its own pixels; Surface.fromImage converts them to the frame.

    Surface.map(el, w, h, quad, { blend, feather })
      blend 'print' multiplies with the photo (ink on paper), 'screen' adds
      light (an image on a display), omitted is plain; feather softens the
      content's edges by that many of its own pixels.
    Surface.fromImage(quad, image, frame, fit)
      corners measured on the photo (image {width, height}) to the frame
      ({width, height}) where the photo is shown with object-fit cover
      (default) or contain, centred.
    Surface.occlude(photo, polygon)
      a copy of the photo element clipped to a polygon (frame pixels), laid
      on top, for whatever stands in front of the surface: a hand, a cup.
*/
(function () {
  function homography(w, h, quad) {
    var x0 = quad[0][0], y0 = quad[0][1], x1 = quad[1][0], y1 = quad[1][1];
    var x2 = quad[2][0], y2 = quad[2][1], x3 = quad[3][0], y3 = quad[3][1];
    var dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2;
    var sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3;
    var den = dx1 * dy2 - dx2 * dy1;
    var g = (sx * dy2 - dx2 * sy) / den, k = (dx1 * sy - sx * dy1) / den;
    var a = x1 - x0 + g * x1, b = x3 - x0 + k * x3, d = y1 - y0 + g * y1, e = y3 - y0 + k * y3;
    return 'matrix3d(' + [a / w, d / w, 0, g / w, b / h, e / h, 0, k / h, 0, 0, 1, 0, x0, y0, 0, 1].join(',') + ')';
  }

  function feather(el, px) {
    var edge = function (direction) { return 'linear-gradient(' + direction + ', transparent, #000 ' + px + 'px, #000 calc(100% - ' + px + 'px), transparent)'; };
    var mask = edge('to right') + ', ' + edge('to bottom');
    el.style.webkitMaskImage = mask; el.style.maskImage = mask;
    el.style.webkitMaskComposite = 'source-in'; el.style.maskComposite = 'intersect';
  }

  function map(el, w, h, quad, options) {
    options = options || {};
    el.style.position = 'absolute'; el.style.left = '0px'; el.style.top = '0px';
    el.style.width = w + 'px'; el.style.height = h + 'px';
    el.style.transformOrigin = '0 0';
    el.style.transform = homography(w, h, quad);
    if (options.blend === 'print') el.style.mixBlendMode = 'multiply';
    else if (options.blend === 'screen') el.style.mixBlendMode = 'screen';
    if (options.feather) feather(el, options.feather);
    return el;
  }

  function fromImage(quad, image, frame, fit) {
    var scale = (fit === 'contain' ? Math.min : Math.max)(frame.width / image.width, frame.height / image.height);
    var ox = (frame.width - image.width * scale) / 2, oy = (frame.height - image.height * scale) / 2;
    return quad.map(function (point) { return [point[0] * scale + ox, point[1] * scale + oy]; });
  }

  function occlude(photo, polygon) {
    var copy = photo.cloneNode(true);
    copy.removeAttribute('id');
    copy.style.position = 'absolute'; copy.style.left = '0px'; copy.style.top = '0px';
    copy.style.width = photo.offsetWidth + 'px'; copy.style.height = photo.offsetHeight + 'px';
    copy.style.clipPath = 'polygon(' + polygon.map(function (point) { return point[0] + 'px ' + point[1] + 'px'; }).join(', ') + ')';
    copy.style.pointerEvents = 'none';
    photo.parentNode.appendChild(copy);
    return copy;
  }

  window.Surface = { homography: homography, map: map, fromImage: fromImage, occlude: occlude, feather: feather };
})();
