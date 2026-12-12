import sanitizeHtml from 'sanitize-html';

const SHAPES = ['svg', 'g', 'defs', 'symbol', 'use', 'title', 'desc', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon'];
const TEXT = ['text', 'tspan'];
const PAINT = ['linearGradient', 'radialGradient', 'stop', 'clipPath', 'mask', 'pattern'];

/** Geometry and paint only: no event handler, no `style` (it can load a URL), no link out of the file. */
const ATTRIBUTES = [
    ...['id', 'class', 'xmlns', 'xmlns:xlink', 'version', 'viewBox', 'preserveAspectRatio', 'width', 'height', 'transform', 'role', 'aria-label'],
    ...['d', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'fx', 'fy', 'dx', 'dy', 'points', 'pathLength'],
    ...['fill', 'fill-rule', 'fill-opacity', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit'],
    ...['stroke-dasharray', 'stroke-dashoffset', 'stroke-opacity', 'opacity', 'color', 'clip-path', 'clip-rule', 'mask'],
    ...['offset', 'stop-color', 'stop-opacity', 'gradientUnits', 'gradientTransform', 'spreadMethod', 'clipPathUnits', 'maskUnits'],
    ...['maskContentUnits', 'patternUnits', 'patternContentUnits', 'patternTransform'],
    ...['font-family', 'font-size', 'font-weight', 'font-style', 'text-anchor', 'letter-spacing'],
    ...['href', 'xlink:href']
];

/** A `href` or a `url(...)` may only point inside the drawing (`#gradient`). */
function pointsOutside(name: string, value: string): boolean {
    if (name.endsWith('href')) {
        return !value.trim().startsWith('#');
    }
    return /url\(/i.test(value) && !/^\s*url\(\s*['"]?#[\w-]+['"]?\s*\)\s*$/i.test(value);
}

/**
 * An SVG is a document that can run scripts, and the widget shows it on the client's site (v5.5 US1.7.7 "sanitised on
 * arrival"): only drawing elements and attributes are kept. Empty when the file is not an SVG drawing.
 */
export function sanitizeSvg(source: string): string {
    const clean = sanitizeHtml(source, {
        allowedTags: [...SHAPES, ...TEXT, ...PAINT],
        allowedAttributes: { '*': ATTRIBUTES },
        // What these elements contain is dropped with them instead of being kept as text.
        nonTextTags: ['script', 'style', 'foreignObject', 'iframe', 'textarea', 'option', 'noscript'],
        parser: { xmlMode: true, lowerCaseTags: false, lowerCaseAttributeNames: false },
        transformTags: {
            '*': (tagName, attribs) => ({
                tagName,
                attribs: Object.fromEntries(Object.entries(attribs).filter(([name, value]) => !pointsOutside(name, value)))
            })
        }
    }).trim();
    return /^<svg[\s>]/.test(clean) ? clean : '';
}
