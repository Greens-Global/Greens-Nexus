// What's New reads two ways (Neil, 12/16/2026): a computer gets rows that
// open the full update, a phone keeps its cards. A test says which window it
// describes - jsdom has no width of its own.
const real = window.matchMedia;

export function onPhone() {
  window.matchMedia = (q) => ({
    matches: /max-width/.test(q), media: q, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; },
  });
}

export function onComputer() {
  window.matchMedia = real;
}
