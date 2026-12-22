'use strict';
// Hide secrets before Claude sees any text: card numbers, Aadhaar-style ids, API keys and tokens.
function luhn(d) {
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = +d[d.length - 1 - i];
    if (i % 2) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}
function redact(text) {
  return String(text)
    .replace(/\b(?:\d[ -]?){13,19}\b/g, (m) => (luhn(m.replace(/\D/g, '')) ? '[card number hidden]' : m))
    .replace(/\b\d{4}[ -]\d{4}[ -]\d{4}\b/g, '[id number hidden]')
    .replace(/\b(sk-(?:ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,})\b/g, '[secret hidden]')
    // Private keys and .env-style secrets.
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[private key hidden]')
    .replace(/\b([A-Z0-9_]*(SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY)[A-Z0-9_]*\s*[=:]\s*)["']?[^\s"'\[]{6,}["']?/g, '$1[secret hidden]')
    // One-time codes: 4-8 digits only when a nearby word says it is a code (so prices and dates stay).
    .replace(/((?:otp|one[- ]time|verification|security|login|auth(?:entication)?|passcode|(?<!(?:zip|postal|pin|area|country|dial|error|status|source|promo|coupon|discount|qr|bar|country|post) )code|कोड)[^\n\d]{0,30})\b(\d{4,8})\b/gi, '$1[code hidden]')
    .replace(/\b(\d{4,8})\b([^\n\d]{0,12}(?:is your|is the)[^\n\d]{0,20}(?:code|otp|password))/gi, '[code hidden]$2')
    // Indian IDs with a fixed shape: PAN (ABCDE1234F), IFSC (HDFC0001234), UPI IDs (name@okhdfcbank).
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, '[PAN hidden]')
    .replace(/\b[A-Z]{4}0[A-Z0-9]{6}\b/g, '[IFSC hidden]')
    .replace(/\b[\w.-]{2,}@(?:ok(?:hdfcbank|icici|sbi|axis)|ybl|ibl|axl|paytm|upi|apl|ptyes|ptsbi|ptaxis|pthdfc)\b/gi, '[UPI ID hidden]')
    // Bank account numbers: 9-18 digits right after "account"/"a/c".
    .replace(/((?:account|a\/c|acct)(?: ?(?:no|number|#))?[.:# ]{0,3})\b(\d{9,18})\b/gi, '$1[account number hidden]');
}


module.exports = { redact, hasCardNumber };

function hasCardNumber(text) {
  for (const run of String(text).match(/\d[\d -]{11,}\d/g) || []) {
    const d = run.replace(/\D/g, '');
    if (d.length < 13 || d.length > 19) continue;
    let sum = 0;
    for (let i = 0; i < d.length; i++) { let x = +d[d.length - 1 - i]; if (i % 2) { x *= 2; if (x > 9) x -= 9; } sum += x; }
    if (sum % 10 === 0) return true;
  }
  return false;
}

