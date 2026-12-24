// Self-contained vector placeholders. No external resources.
const svg = (box: string, body: string) =>
  'data:image/svg+xml;charset=utf-8,' +
  encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="' + box + '">' + body + '</svg>');
export const face = svg(
  '0 0 80 80',
  `<rect width="80" height="80" fill="#bed4fd"/><path fill="#212840" d="M7 80Q1 15 31 9Q65 0 71 35L76 80"/><path fill="#55608e" d="M10 80Q22 60 39 61T72 80"/><path d="M33 57h14v10l-7 8-7-8" fill="#ffdfd5"/><path d="M17 38Q23 15 46 19T62 47Q58 63 40 65Q20 63 17 38" fill="#ffe5d8"/><path d="M15 54Q3 21 28 12Q70 0 67 54L48 24L52 39L34 25L28 39L28 31Z" fill="#303957"/><path d="M18 27Q24 10 48 13Q27 15 18 27" fill="#687398"/><path d="M23 43h10m13 0h10" stroke="#342e47" stroke-width="2.4"/><path d="M29 44v4m21-4v4" stroke="#475889" stroke-width="5"/><path d="M26 52h5m17 0h5" stroke="#ffa9a5" stroke-width="2"/><path d="M37 57h6" stroke="#885863"/><path d="M9 39Q8 6 39 6T71 40" fill="none" stroke="#171e35" stroke-width="5"/><rect x="5" y="35" width="12" height="23" rx="6" fill="#20233c"/><rect x="63" y="35" width="12" height="23" rx="6" fill="#20233c"/><path d="M69 40v11" stroke="#83c8ff" stroke-width="3"/><path d="M54 26l7-6m-5 10 7-6" stroke="#ef7884" stroke-width="2"/>`,
);
export function coast(hour: number) {
  const [top, mid, sun, sea, far, ink] = [
    ['#5276ac', '#ffa89a', '#ffedbf', '#607ba1', '#746d90', '#203653'],
    ['#285d90', '#a9e4f6', '#fffde1', '#3589ac', '#6c9fbd', '#133c54'],
    ['#111e42', '#91699d', '#fffde7', '#344c78', '#4f4b76', '#121934'],
  ][hour];
  return svg(
    '0 0 800 446',
    `<defs><linearGradient id="sky" x2="0" y2="1"><stop stop-color="${top}"/><stop offset=".62" stop-color="${mid}"/><stop offset="1" stop-color="${sun}"/></linearGradient><linearGradient id="water" x2="0" y2="1"><stop stop-color="${mid}"/><stop offset=".65" stop-color="${sea}"/></linearGradient><radialGradient id="glow"><stop stop-color="${sun}" stop-opacity=".85"/><stop offset="1" stop-color="${sun}" stop-opacity="0"/></radialGradient></defs>
 <rect width="800" height="310" fill="url(#sky)"/><circle cx="510" cy="215" r="180" fill="url(#glow)"/><circle cx="510" cy="${215 - hour * 58}" r="${hour === 2 ? 18 : 33}" fill="${sun}"/>
 <g fill="${sun}" opacity=".5"><path d="M72 132l164-24 36 6 42-7 126 6-152 5zM428 70l130-19 73 6 72-5 77 10-174 1zM340 178l96-10 45 7 145 2-190 1zM0 165l80-7 160 13-240 2z"/></g>
 <path d="M0 220l123-27 49 18 55 9 39 18 45-2 75 21 65 1 76 8 46-19 27 2 60-27 37 4 103-32v112H0" fill="${far}"/>
 <path d="M0 201l100 23 26 19 65 4 87 29 72 14H0M800 220l-72 24-37 24-78 18h187" fill="${ink}" opacity=".66"/>
 <path d="M0 282H800V446H0Z" fill="url(#water)"/>
 ${Array.from({ length: 75 }, (_, i) => '<path d="M' + (510 + Math.sin(95 * i) * (10 + i * 1.6)) + ' ' + (283 + i * 1.7) + 'h' + (2 + (i % 17) * 2) + '" stroke="' + sun + '" stroke-width="1.7" opacity=".77"/>').join('')}
 ${Array.from({ length: 90 }, (_, i) => '<path d="M' + ((i * 71) % 800) + ' ' + (283 + ((i * 53) % 118)) + 'h' + (6 + (i % 37)) + '" stroke="' + sea + '" opacity=".62"/>').join('')}
 <g stroke="${ink}" fill="none"><path stroke-width="3" d="M320 85q10-2 15 5 5-10 15-11m13 17q5-2 9 5 4-9 10-9"/>
 <path stroke-width="3" d="M-20 32Q310 160 620 115T880 60M0 64q350 128 800 45M0 6q300 115 800 52"/>
 <path d="M120 18l-6 442M168 33l-4 414" stroke-width="10"/><path stroke-width="6" d="M74 63h138m-133 34h146M92 50v16m104 19v13M102 360h77"/>
 <path stroke-width="8" d="M0 346l800 38M0 369l800 37"/>${Array.from({ length: 11 }, (_, i) => '<path stroke-width="6" d="M' + i * 79 + ' ' + (341 + i * 3.8) + 'v124"/>').join('')}</g><path d="M0 381l120-6 143 15 537 33v23H0" fill="${ink}"/>
 <g fill="${ink}"><path d="M0 302l81-14 37 19H0Z"/><rect y="305" width="103" height="86"/><path d="M738 314l10-14 7 14 6-6 7 5 10 47h-49Z"/></g><path d="M12 325h13m5 0h14m30 0h14" stroke="${sun}" stroke-width="10"/>`,
  );
}
