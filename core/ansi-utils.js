// core/ansi-utils.js

function stripAnsi(str) {
  // eslint-disable-next-line no-control-regex
  // OSC/DCS go first: a truncated OSC must stop at the next ESC, and that ESC (e.g. the one
  // starting a following color code) has to still be there when the OSC rules run (Issue #1040).
  return str
    // One left-to-right pass: a complete OSC eats its terminator, a truncated one (ConPTY)
    // stops at the next ESC. Two passes let a later complete OSC take that ESC with it.
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '') // OSC (title, hyperlinks), complete or truncated
    .replace(/\x1bP[^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // DCS device control strings
    // CSI per ECMA-48: parameter bytes 0x30–0x3F, intermediate 0x20–0x2F, final 0x40–0x7E
    // (covers ESC[>1u keyboard protocol, ESC[2 q cursor shape, ESC[15~ keys, ESC[4:3m); 8-bit C1 CSI too.
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][AB012]/g, '')            // charset switches
    .replace(/\x1b[=>Nc7-9]/g, '')              // misc escape sequences
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ''); // control chars (keep \n \r \t)
}

// One-line, human-readable reason taken from terminal output (error text shown in the UI):
// strips escape sequences, color codes whose ESC was already lost ("[90m"), box-drawing / block
// glyphs from TUI frames, then collapses whitespace and truncates.
function cleanReason(str, max = 300) {
  const text = stripAnsi(String(str == null ? '' : str))
    .replace(/\[\??[0-9][0-9;]{0,23}[A-Za-z]/g, '')
    .replace(/[\u2500-\u259F\u25A0-\u25FF\uE000-\uF8FF\uFFFD]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

module.exports = { stripAnsi, cleanReason };
