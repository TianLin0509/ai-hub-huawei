// core/ansi-utils.js

function stripAnsi(str) {
  // eslint-disable-next-line no-control-regex
  return str
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')   // CSI sequences (colors, cursor, scroll)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC sequences (title, hyperlinks)
    .replace(/\x1b\][^\x07\x1b]*/g, '')        // unterminated OSC (ConPTY truncation)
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
