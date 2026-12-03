import { describe, it, expect } from 'vitest';
import { pinFor, hasAddress, coordFromUrl, linkUnreadable } from './geo.js';

describe('pinFor', () => {
  it('prefers a coordinate in the Google Maps link, then the server point, else nothing', () => {
    expect(pinFor({ mapUrl: 'https://www.google.com/maps/@33.17,-117.09,16z', geo: { lat: 1, lng: 2 } })).toEqual([33.17, -117.09]);
    expect(pinFor({ geo: { lat: 33.17, lng: -117.09, for: 'x' } })).toEqual([33.17, -117.09]);
    expect(pinFor({ geo: { lat: null, lng: null, for: 'x' } })).toBeNull();
    expect(pinFor({ address: '1 Main St' })).toBeNull();
    expect(pinFor(null)).toBeNull();
  });
  it('knows whether there is anything to place', () => {
    expect(hasAddress({ city: 'Austin' })).toBe(true);
    expect(hasAddress({ name: 'X' })).toBe(false);
  });
  it('still reads a coordinate out of a pasted link', () => {
    expect(coordFromUrl('https://www.google.com/maps/place/x/@30.26,-97.74,17z')).toEqual([30.26, -97.74]);
  });
  it('reads the place before the map view, like the server (backend/maps_link.py)', () => {
    const place = 'https://www.google.com/maps/place/Greens/@33.17,-117.10,17z/data=!3m1!4b1!4m6!3m5!8m2!3d33.1712345!4d-117.0912345';
    expect(coordFromUrl(place)).toEqual([33.1712345, -117.0912345]);
    expect(coordFromUrl('https://www.google.com/maps?q=33.1,-117.2&ll=34,-118')).toEqual([33.1, -117.2]);
    expect(coordFromUrl('33.17, -117.09')).toEqual([33.17, -117.09]);
    expect(coordFromUrl('https://maps.app.goo.gl/AbC123')).toBeNull();
    expect(coordFromUrl('0, 0')).toBeNull();
  });
  it("takes the server's reading of the link, never a reading of an older link", () => {
    const link = 'https://maps.app.goo.gl/AbC123';
    expect(pinFor({ mapUrl: link, geo: { lat: 30.1, lng: -97.1, source: 'link', link } })).toEqual([30.1, -97.1]);
    // the link changed and the server has not read it yet: the old link's point is not shown
    expect(pinFor({ mapUrl: 'https://maps.app.goo.gl/New', geo: { lat: 30.1, lng: -97.1, source: 'link', link } })).toBeNull();
    expect(linkUnreadable({ mapUrl: link, geo: { lat: 30, lng: -97, for: 'x', badLink: link } })).toBe(true);
    expect(linkUnreadable({ mapUrl: link, geo: { lat: 30, lng: -97, for: 'x' } })).toBe(false);
  });
});
