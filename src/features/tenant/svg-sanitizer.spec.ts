import { sanitizeSvg } from './svg-sanitizer';

const SVG = 'xmlns="http://www.w3.org/2000/svg"';

describe('sanitizeSvg — the logo the widget shows on the client site (v5.5 US1.7.7)', () => {
    it('keeps a drawing as it is, camel-cased names and inner references included', () => {
        const logo =
            `<svg ${SVG} viewBox="0 0 10 10"><defs><linearGradient id="g"><stop offset="0" stop-color="#fff"></stop></linearGradient></defs>` +
            '<path d="M0 0h10v10z" fill="url(#g)"></path><use href="#g"></use></svg>';

        expect(sanitizeSvg(`<?xml version="1.0"?>${logo}`).replace(/ \/>|\/>/g, '>')).toContain('<path d="M0 0h10v10z" fill="url(#g)"');
        expect(sanitizeSvg(logo)).toContain('viewBox="0 0 10 10"');
        expect(sanitizeSvg(logo)).toContain('<linearGradient id="g">');
        expect(sanitizeSvg(logo)).toContain('href="#g"');
    });

    it.each([
        ['a script', '<script>alert(1)</script>', 'alert'],
        ['a script inside CDATA', '<script><![CDATA[alert(1)]]></script>', 'alert'],
        ['an event handler', '<rect width="1" onload="alert(1)"/>', 'alert'],
        ['an event handler in capitals', '<rect width="1" ONLOAD="alert(1)"/>', 'alert'],
        ['embedded HTML', '<foreignObject><iframe src="https://evil.test"/></foreignObject>', 'evil'],
        ['a javascript link', '<a href="javascript:alert(1)"><text>hi</text></a>', 'javascript'],
        ['a reference to another file', '<use href="https://evil.test/x.svg#a"/>', 'evil'],
        ['a namespaced reference to another file', '<use xlink:href="https://evil.test/x.svg#a"/>', 'evil'],
        ['an external image', '<image href="https://evil.test/pixel.png"/>', 'evil'],
        ['a style sheet', '<style>@import url(https://evil.test/a.css);</style>', 'evil'],
        ['a style attribute', '<rect style="background:url(https://evil.test)"/>', 'evil'],
        ['a paint that loads a URL', '<rect fill="url(https://evil.test#a)"/>', 'evil'],
        ['an animation that sets a link', '<use href="#a"><set attributeName="href" to="javascript:alert(1)"/></use>', 'javascript']
    ])('removes %s', (_, content, trace) => {
        const clean = sanitizeSvg(`<svg ${SVG}>${content}<circle r="1"/></svg>`);

        expect(clean).not.toContain(trace);
        expect(clean).toContain('<circle r="1"');
    });

    it.each(['', 'not an image', '<html><body>hi</body></html>', '<script>alert(1)</script>'])('answers nothing for %p, which is no SVG', (file) => {
        expect(sanitizeSvg(file)).toBe('');
    });
});
