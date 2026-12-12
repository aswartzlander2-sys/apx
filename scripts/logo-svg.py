# Turns the Antiplex ASCII logo (logo.txt) into crisp SVGs: the full wordmark and a square "A" mark.
# Each character cell is drawn as shapes, so it looks the same everywhere (no font needed).
import sys
src = open(sys.argv[1], encoding='utf-8').read().rstrip().split('\n')
W, H = 10, 20          # cell size
t = 2.2                # line thickness for the double-line box characters
def cell(ch, x, y, fill):
    X, Y = x * W, y * H
    out = []
    r = lambda a, b, w, h: out.append(f'<rect x="{X+a:.2f}" y="{Y+b:.2f}" width="{w:.2f}" height="{h:.2f}"/>')
    g1, g2 = 3.0, 7.0   # the two parallel lines inside a cell
    v1, v2 = 7.0, 13.0
    if ch == '█': r(0, 0, W + 0.6, H + 0.6)
    elif ch == '═': r(0, v1 - t/2, W, t); r(0, v2 - t/2, W, t)
    elif ch == '║': r(g1 - t/2, 0, t, H); r(g2 - t/2, 0, t, H)
    elif ch == '╔': r(g1 - t/2, v1 - t/2, W - g1 + t/2, t); r(g1 - t/2, v1 - t/2, t, H - v1 + t/2); r(g2 - t/2, v2 - t/2, W - g2 + t/2, t); r(g2 - t/2, v2 - t/2, t, H - v2 + t/2)
    elif ch == '╗': r(0, v1 - t/2, g2 + t/2, t); r(g2 - t/2, v1 - t/2, t, H - v1 + t/2); r(0, v2 - t/2, g1 + t/2, t); r(g1 - t/2, v2 - t/2, t, H - v2 + t/2)
    elif ch == '╚': r(g1 - t/2, 0, t, v2 + t/2); r(g1 - t/2, v2 - t/2, W - g1 + t/2, t); r(g2 - t/2, 0, t, v1 + t/2); r(g2 - t/2, v1 - t/2, W - g2 + t/2, t)
    elif ch == '╝': r(g2 - t/2, 0, t, v2 + t/2); r(0, v2 - t/2, g2 + t/2, t); r(g1 - t/2, 0, t, v1 + t/2); r(0, v1 - t/2, g1 + t/2, t)
    return out
def svg(lines, x0, x1, fill, pad=0):
    shapes = []
    for y, line in enumerate(lines):
        for x, ch in enumerate(line[x0:x1]):
            shapes += cell(ch, x, y, fill)
    w, h = (x1 - x0) * W, len(lines) * H
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{-pad} {-pad} {w+2*pad} {h+2*pad}" fill="{fill}" shape-rendering="crispEdges">' + ''.join(shapes) + '</svg>\n'
width = max(len(l) for l in src)
lines = [l.ljust(width) for l in src]
open(sys.argv[2] + '/antiplex-wordmark.svg', 'w').write(svg(lines, 0, width, '#ffffff'))
open(sys.argv[2] + '/antiplex-wordmark-dark.svg', 'w').write(svg(lines, 0, width, '#0b0b0c'))
# the "A" (first 9 columns, first 6 rows) as the app mark on a black rounded tile
a = svg(lines[:6], 0, 9, '#ffffff')
inner = a[a.index('>') + 1:a.rindex('</svg>')]
mark = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect width="128" height="128" rx="30" fill="#0b0b0c"/><rect x="1" y="1" width="126" height="126" rx="29" fill="none" stroke="#3a3a3e" stroke-width="2"/><g transform="translate(26 30) scale(0.84 0.56)" fill="#fff" shape-rendering="crispEdges">{inner}</g></svg>\n'
open(sys.argv[2] + '/logo.svg', 'w').write(mark)
print('ok', width, len(lines))
