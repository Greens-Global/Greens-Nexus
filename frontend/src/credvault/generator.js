// Passwords - the generator (12/01/2026; a fixed 16 characters before).
// A password of 8-64 characters from the letters, numbers and symbols that are
// switched on, or a passphrase of 4-8 words. Everything comes from the
// browser's cryptographic generator (never Math.random), one unbiased draw at
// a time (randomInt rejects the values that would favor low numbers).

// No look-alikes (I l 1 O 0), so a password read aloud or typed from the
// screen goes in right the first time.
const UPPER = "ABCDEFGHJKMNPQRSTUVWXYZ";
const LOWER = "abcdefghjkmnpqrstuvwxyz";
const DIGITS = "23456789";
const SYMBOLS = "!@#$%&*";

export const LENGTH = { min: 8, max: 64, start: 20 };
export const WORD_COUNT = { min: 4, max: 8, start: 5 };
export const SEPARATORS = [["-", "Hyphen"], [".", "Period"], ["_", "Underscore"], [" ", "Space"]];
export const START = { kind: "password", length: LENGTH.start, letters: true, numbers: true, symbols: true, words: WORD_COUNT.start, separator: "-" };

// Short, common, easy to spell words. 300 words is about 8.2 bits each, so
// five words plus the digit is about 44 bits - fine for a site that limits
// tries; pick Password for an account that matters more.
export const WORDS = (
  "able acid aged also apple arch area army atom aunt away baby back bake ball band bank barn base bath beach " +
  "bean bear beef bell belt bench best bike bird blue boat body bold bone book boot born boss bowl brave bread " +
  "brick bright brook brush cabin cake calm camel camp canal candle cane card cargo carpet cart cash castle cave " +
  "cedar chair chalk charm chess chief chin city clay clean cliff clock cloud coach coast coin comet coral corn " +
  "cotton couch crane creek crisp crown cube cups dance dawn deer desk dial diary dime dinner dish dock dove draft " +
  "dream dress drum duck dune eagle earth easy echo edge eight elbow elder ember empty energy equal event exit " +
  "fable fair falcon farm fern ferry fiber field film final flag flame flash fleet flute focus forest fork fossil " +
  "frame fresh frost fruit gale garden gate gecko giant glass globe glove goat gold grain grape grass gravel " +
  "green grove guide habit hammer harbor hatch hawk hazel heart hedge helmet hero hill honey hook horse hotel " +
  "house humble island ivory jacket jelly jewel judge juice jungle kayak kettle kind kite kitten knee knot ladder " +
  "lake lamp lantern laser lava lawn leaf lemon level light lilac linen lion lobster lodge lunar magnet maple " +
  "marble meadow medal melon metal mint mirror model moon moss motor mount music nest noble north novel nutmeg " +
  "oasis ocean olive onion orbit otter oven owl paddle palace panda paper parade parrot pasta peach pearl pebble " +
  "pencil pepper piano pilot pine pixel planet plaza plum pocket polar pond poppy prism pulse puzzle quartz quiet " +
  "rabbit radar rain ranch raven reef ribbon ridge river robin rocket rose royal ruby saddle sail salt sand " +
  "satin scout shell shore silver sketch slate smile snow solar spark spice spoon spring stable star stone storm"
).split(" ");

/** 0..n-1, every value equally likely. */
export function randomInt(n) {
  const limit = Math.floor(0x100000000 / n) * n;     // the largest multiple of n below 2^32
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) return buf[0] % n;
  }
}

const pick = (s) => s[randomInt(s.length)];
const clamp = (v, { min, max, start }) => Math.min(max, Math.max(min, Number(v) || start));

/** A password: at least one of each kind switched on (so it reads Strong when
 *  it can), the rest drawn from all of them, then shuffled. */
export function generatePassword({ length = LENGTH.start, letters = true, numbers = true, symbols = true } = {}) {
  const sets = [...(letters || !(numbers || symbols) ? [UPPER, LOWER] : []), ...(numbers ? [DIGITS] : []), ...(symbols ? [SYMBOLS] : [])];
  const all = sets.join("");
  const out = sets.map(pick);
  while (out.length < clamp(length, LENGTH)) out.push(pick(all));
  for (let i = out.length - 1; i > 0; i--) { const j = randomInt(i + 1); [out[i], out[j]] = [out[j], out[i]]; }
  return out.join("");
}

/** A passphrase: Capitalized words with the separator between them and one
 *  digit after one of them - "Maple-River7-Stone-Candle-Owl". */
export function generatePassphrase({ words = WORD_COUNT.start, separator = "-" } = {}) {
  const list = Array.from({ length: clamp(words, WORD_COUNT) }, () => { const w = pick(WORDS); return w[0].toUpperCase() + w.slice(1); });
  list[randomInt(list.length)] += pick("0123456789");
  return list.join(SEPARATORS.some(([s]) => s === separator) ? separator : "-");
}

/** "weak" | "fair" | "strong" - exactly the server's _eval_strength
 *  (routers/credvault.py): a point each for 12+ characters (counted by code
 *  point, as Python counts), a capital, a number and a symbol; 3+ is strong. */
export function passwordStrength(pwd) {
  if (!pwd) return "weak";
  const s = ([...pwd].length >= 12 ? 1 : 0) + (/[A-Z]/.test(pwd) ? 1 : 0) + (/[0-9]/.test(pwd) ? 1 : 0) + (/[^A-Za-z0-9]/.test(pwd) ? 1 : 0);
  return s >= 3 ? "strong" : s >= 2 ? "fair" : "weak";
}

export const generate =(o = START) => (o.kind === "passphrase" ? generatePassphrase(o) : generatePassword(o));
