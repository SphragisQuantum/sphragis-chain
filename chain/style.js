// The look shared by the live screen and the wallet: the brand colours and the engraved panels.
// Colour follows the terminal: full colour where it says so, 256 colours otherwise, none with NO_COLOR.
const out = process.stdout;

export const colours = process.env.NO_COLOR ? 0 : /truecolor|24bit/i.test(process.env.COLORTERM ?? '') ? 2 : out.isTTY && out.hasColors?.(256) ? 1 : process.env.FORCE_COLOR ? 2 : 0;
const paint = (rgb, ansi256) => text => (colours === 2 ? `\x1b[38;2;${rgb}m${text}\x1b[39m` : colours === 1 ? `\x1b[38;5;${ansi256}m${text}\x1b[39m` : text);
export const lilac = paint('104;90;160', 61); // #685AA0, the brand colour
export const white = paint('255;255;255', 231); // the SPHRAGIS wordmark
export const light = paint('154;139;214', 141); // #9A8BD6
export const green = paint('111;191;115', 71);
export const amber = paint('217;164;65', 179);
export const red = paint('217;95;95', 167);
export const dim = text => (colours ? `\x1b[2m${text}\x1b[22m` : text);
export const bold = text => (colours ? `\x1b[1m${text}\x1b[22m` : text);
export const visible = text => text.replace(/\x1b\[[0-9;]*m/g, '');
export const width = text => [...visible(text)].length;
export const pad = (text, size) => text + ' '.repeat(Math.max(0, size - width(text)));
export const cut = (text, size) => (width(text) <= size ? text : [...visible(text)].slice(0, Math.max(0, size - 1)).join('') + '…');

// The network as a small tag, like the apps' TESTNET tag: white on the brand colour, or [TESTNET] without colour.
// The word comes from the network's id or name: 'sphragis-testnet-1', 'Sphragis testnet' or 'testnet' all give TESTNET.
export const netWord = name => {
  const text = String(name ?? '');
  if (/testnet/i.test(text)) return 'TESTNET';
  if (/instant/i.test(text)) return 'INSTANT';
  if (/local/i.test(text)) return 'LOCAL';
  if (/main/i.test(text)) return 'MAINNET';
  return text.replace(/^sphragis[- ]*/i, '').toUpperCase();
};
export const tag = name => {
  const word = netWord(name);
  if (!word) return '';
  return colours === 2 ? `\x1b[48;2;104;90;160m\x1b[38;2;255;255;255m\x1b[1m ${word} \x1b[0m` : colours === 1 ? `\x1b[48;5;61m\x1b[38;5;231m\x1b[1m ${word} \x1b[0m` : `[${word}]`;
};

// An engraved rule with a title, as in the live screen:  ── WALLET ────────  and the network's tag at the end, if given.
export const rule = (title, size, network) => {
  const end = network ? ` ${tag(network)} ${lilac('──')}` : '';
  return `  ${lilac('──')} ${bold(title)} ${lilac('─'.repeat(Math.max(0, size - width(title) - 8 - width(end))))}${end}`;
};

// A table with a dim heading row. `right` lists the columns set to the right, as numbers are.
export function table(head, rows, right = []) {
  const sizes = head.map((title, i) => Math.max(width(title), ...rows.map(row => width(row[i] ?? ''))));
  const cell = (text, i) => (right.includes(i) ? ' '.repeat(sizes[i] - width(text)) + text : pad(text, sizes[i]));
  const line = cells => `  ${cells.map((text, i) => cell(text ?? '', i)).join('  ').trimEnd()}`;
  return [line(head.map(title => dim(title))), ...rows.map(line)].join('\n');
}

// A titled panel of label and value rows, the width of the terminal (60 to 100 columns).
export function panel(title, rows, size = Math.max(60, Math.min(100, out.columns || 80)), network) {
  const label = Math.max(12, ...rows.filter(Boolean).map(([name]) => width(name) + 2));
  return [rule(title, size, network), ...rows.map(row => (row ? `  ${dim(row[0].padEnd(label))}${row[1]}` : ''))].join('\n');
}
