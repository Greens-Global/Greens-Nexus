import { describe, it, expect } from 'vitest';
import { formatPhone, phoneParts, dialOfCountry, formatPhoneRest, maskPhone, isPhoneCode, countryOfZone, telHref, profileCountry } from './phone';
import { formatPhoneRest as fromTheBox } from '../components/PhoneField';

// One way to read a phone number (Neil, 12/29/2026). The shapes are the ones
// production holds: of 61 mobile numbers, 26 are ten bare digits, 20 a "+"
// and digits in other groupings and 9 already standard.
describe('formatPhone', () => {
  it('ten bare digits are a US number, or an Indian one for a person in India', () => {
    expect(formatPhone('9494003330')).toBe('+1 (949) 400-3330');
    expect(formatPhone('9494003330', 'US')).toBe('+1 (949) 400-3330');
    expect(formatPhone('9876543210', 'IN')).toBe('+91 98765 43210');
    expect(formatPhone('9876543210', 'in')).toBe('+91 98765 43210');
    // Any other country, or none: +1.
    expect(formatPhone('9494003330', 'GB')).toBe('+1 (949) 400-3330');
  });

  it('ten digits typed with their own marks read the same', () => {
    for (const typed of ['(949) 400-3330', '949.400.3330', '949-400-3330', '949 400 3330', ' 9494003330 ']) {
      expect(formatPhone(typed)).toBe('+1 (949) 400-3330');
    }
    expect(formatPhone('98765 43210', 'IN')).toBe('+91 98765 43210');
  });

  it('eleven bare digits that start with 1 are a US number written with its 1', () => {
    expect(formatPhone('19494003330')).toBe('+1 (949) 400-3330');
    expect(formatPhone('1 (949) 400-3330')).toBe('+1 (949) 400-3330');
    // The person's country does not change what a leading 1 means.
    expect(formatPhone('19494003330', 'IN')).toBe('+1 (949) 400-3330');
  });

  it('a "+" and digits in any grouping take the standard one for +1 and +91', () => {
    for (const stored of ['+19494003330', '+1 949 400 3330', '+1 949-400-3330', '+1(949)400-3330', '+1 (949) 400 3330', '+1.949.400.3330']) {
      expect(formatPhone(stored)).toBe('+1 (949) 400-3330');
    }
    for (const stored of ['+919876543210', '+91 9876543210', '+91-98765-43210', '+91 98 7654 3210']) {
      expect(formatPhone(stored)).toBe('+91 98765 43210');
    }
    // The code on the number wins over the person's country.
    expect(formatPhone('+19494003330', 'IN')).toBe('+1 (949) 400-3330');
  });

  it('a number already standard is left exactly so', () => {
    for (const stored of ['+1 (949) 400-3330', '+91 98765 43210']) expect(formatPhone(stored, 'IN')).toBe(stored);
  });

  it('another country is its code, a space and its digits', () => {
    expect(formatPhone('+442079460000')).toBe('+44 2079460000');
    expect(formatPhone('+44 20 7946 0000')).toBe('+44 2079460000');
    expect(formatPhone('+353 1 234 5678')).toBe('+353 12345678');
    expect(formatPhone('+971501234567')).toBe('+971 501234567');
  });

  it('a number it does not understand comes back exactly as stored', () => {
    for (const stored of [
      '949-400-3330 x12', '(949) 400-3330 ext. 5', 'N/A', 'call the front desk',   // an extension, letters
      '400-3330', '94940033', '949400333012',                                        // too few or too many digits
      '+1 949 400 333', '+1 949 400 33301', '+91 98765 4321',                        // the wrong count for its code
      '09876543210', '919876543210',                                                 // eleven or twelve with no "+"
      '+999 1234567', '+', '+1', '949/400/3330', '  x  ',
    ]) expect(formatPhone(stored, 'IN')).toBe(stored);
  });

  it('empty stays empty', () => {
    for (const none of ['', '   ', null, undefined]) expect(formatPhone(none)).toBe('');
  });
});

describe('how a stored number opens in the phone box', () => {
  it('its own code when it has one, else the country given, else +1', () => {
    expect(phoneParts('+91 98765 43210', 'US')).toEqual({ dial: '+91', rest: '98765 43210' });
    expect(phoneParts('9876543210', 'IN')).toEqual({ dial: '+91', rest: '9876543210' });
    expect(phoneParts('9494003330')).toEqual({ dial: '+1', rest: '9494003330' });
    expect(phoneParts('9494003330', 'ZZ')).toEqual({ dial: '+1', rest: '9494003330' });
    expect(phoneParts('', 'IN')).toEqual({ dial: '+91', rest: '' });
    expect(phoneParts('19494003330', 'IN')).toEqual({ dial: '+1', rest: '9494003330' });
  });

  it('knows a country\'s code', () => {
    expect([dialOfCountry('IN'), dialOfCountry('us'), dialOfCountry('GB'), dialOfCountry(''), dialOfCountry('ZZ')]).toEqual(['+91', '+1', '+44', '', '']);
  });

  it('the grouping is the phone box\'s own', () => {
    expect(fromTheBox).toBe(formatPhoneRest);
    expect(formatPhoneRest('+1', '555123')).toBe('(555) 123');
  });
});

// The mask one box types through: Nexus Sign's phone fields and the single
// phone box (Neil, 12/29/2026).
describe('maskPhone', () => {
  const type = (keys, country) => [...keys].reduce((v, k) => maskPhone(v + k, country), '');

  it('digits with no "+" take the country given: India for IN, +1 for anything else', () => {
    expect(type('5551234567')).toBe('+1 (555) 123-4567');
    expect(type('5551234567', 'GB')).toBe('+1 (555) 123-4567');
    expect(type('15551234567')).toBe('+1 (555) 123-4567');
    expect(type('9876543210', 'IN')).toBe('+91 98765 43210');
    expect(maskPhone('919876543210', 'in')).toBe('+91 98765 43210');
    expect(maskPhone('555')).toBe('+1 555');
  });

  it('a code typed is the code, whatever the country given', () => {
    expect(type('+919876543210')).toBe('+91 98765 43210');
    expect(type('+15551234567', 'IN')).toBe('+1 (555) 123-4567');
    expect(maskPhone('+1-555-123-4567')).toBe('+1 (555) 123-4567');
    expect(maskPhone('+44 20 7946 0000')).toBe('+44 2079460000');
    for (const code of ['+', '+9', '+91', '+1']) {
      expect(maskPhone(code)).toBe(code);
      expect(isPhoneCode(code)).toBe(true);
    }
    expect(isPhoneCode('+91 9')).toBe(false);
    expect(isPhoneCode('')).toBe(false);
  });

  it('letters, and a "+" with no code behind it, are left as typed', () => {
    expect(maskPhone('N/A')).toBe('N/A');
    expect(maskPhone('555-1234 ext 5')).toBe('555-1234 ext 5');
    // The code was deleted: it is not read as another country's, and it can be typed again.
    expect(maskPhone('+ (555) 123-4567')).toBe('+ (555) 123-4567');
    expect(maskPhone('+91 (555) 123-4567')).toBe('+91 55512 34567');
    expect(maskPhone('')).toBe('');
    expect(maskPhone(null)).toBe('');
  });
});

describe('a link that dials', () => {
  it('carries the code and digits of a number that is understood', () => {
    expect(telHref('9494003330')).toBe('tel:+19494003330');
    expect(telHref('(949) 400-3330')).toBe('tel:+19494003330');
    expect(telHref('9876543210', 'IN')).toBe('tel:+919876543210');
    expect(telHref('+91 98765 43210')).toBe('tel:+919876543210');
    expect(telHref('+44 20 7946 0000')).toBe('tel:+442079460000');
  });

  it('keeps the digits a number has when it is not understood', () => {
    expect(telHref('400-3330')).toBe('tel:4003330');
    expect(telHref('949-400-3330 x12')).toBe('tel:949400333012');
    expect(telHref('')).toBe('tel:');
  });

  it('knows a zone that says India', () => {
    expect([countryOfZone('Asia/Kolkata'), countryOfZone('Asia/Calcutta'), countryOfZone('America/Los_Angeles'), countryOfZone('')]).toEqual(['IN', 'IN', '', '']);
  });
  it('a person\'s own profile gives the record\'s country, else the one their zone says', () => {
    expect(profileCountry({ workCountry: 'IN', country: 'US', timeZone: 'America/Los_Angeles' })).toBe('IN');
    expect(profileCountry({ country: 'US', timeZone: 'Asia/Kolkata' })).toBe('US');
    expect(profileCountry({ timeZone: '', detectedTimeZone: 'Asia/Kolkata' })).toBe('IN');
    expect(profileCountry({ timeZone: 'America/Los_Angeles', detectedTimeZone: 'Asia/Kolkata' })).toBe('');
    expect(profileCountry(null)).toBe('');
  });
});
