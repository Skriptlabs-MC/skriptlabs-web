// 3x5 pixel letters. Each digit is one row, and its three bits are the pixels from left to right.
const GLYPHS = {
  A: '25755', B: '65656', C: '34443', D: '65556', E: '74647', F: '74644', G: '34553', H: '55755', I: '72227',
  J: '11152', K: '55655', L: '44447', M: '57755', N: '65555', O: '25552', P: '65644', Q: '25563', R: '65655',
  S: '34216', T: '72222', U: '55557', V: '55552', W: '55775', X: '55255', Y: '55222', Z: '71247', 0: '75557',
  1: '26227', 2: '61247', 3: '61216', 4: '55711', 5: '74616', 6: '34752', 7: '71222', 8: '75757', 9: '75716',
};
const STONE = ['#3d424a', '#464c55', '#50565f'];
// Named after the Minecraft ores: copper, gold, emerald, redstone, lapis, diamond, amethyst, quartz.
const ORES = ['#ef9a76', '#f6cb45', '#57d98d', '#ff8a80', '#94b2ff', '#6be3e6', '#cbaaf7', '#f1e9e0'];

function hash(text) {
  let value = 2166136261;
  for (const char of text) value = Math.imul(value ^ char.codePointAt(0), 16777619);
  return value >>> 0;
}

/** Draws a 9x9 stone block with up to two initials. Packages with the same first tag share a letter color. */
export function monogram(name, title, tag) {
  const words = title.toUpperCase().match(/[A-Z0-9]+/g) ?? name.toUpperCase().match(/[A-Z0-9]+/g) ?? ['0'];
  const letters = words.length > 1 ? words[0][0] + words[1][0] : words[0].slice(0, 2);
  const left = letters.length === 2 ? 1 : 3;

  const shades = ['', '', ''];
  for (let i = 0; i < 81; i++) shades[hash(name + i) % 3] += `M${i % 9} ${Math.floor(i / 9)}h1v1h-1z`;
  let ink = '';
  [...letters].forEach((letter, n) => [...GLYPHS[letter]].forEach((row, y) => {
    for (let x = 0; x < 3; x++) if (row & (4 >> x)) ink += `M${left + n * 4 + x} ${y + 2}h1v1h-1z`;
  }));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9" shape-rendering="crispEdges">${
    shades.map((path, i) => `<path fill="${STONE[i]}" d="${path}"/>`).join('')
  }<path fill="${ORES[hash(tag || name) % ORES.length]}" d="${ink}"/></svg>`;
}
