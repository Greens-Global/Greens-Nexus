// The screen lock's PIN, on the typing side (backend/screen_lock.py too_easy
// has the same rule and the last word).
export const PIN_DIGITS = 4;
export function tooEasy(pin) {
  return new Set(pin).size === 1 || '01234567890'.includes(pin) || '09876543210'.includes(pin)
    || pin.slice(0, 2) === pin.slice(2) || (pin[0] === pin[1] && pin[2] === pin[3])
    || /^(19|20)/.test(pin) || pin === '2580' || pin === '0852';
}
