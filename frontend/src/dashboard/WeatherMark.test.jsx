import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({ weatherHere: vi.fn() }));
vi.mock('../api', () => ({ api }));
vi.mock('./weatherWidget.jsx', () => ({ ForecastPopup: ({ title, note }) => <div role="dialog" aria-label={title}>{note}</div> }));
const { default: WeatherMark, pictureOf } = await import('./WeatherMark');

const answer = (o = {}) => ({ from: 'site', place: 'Temecula', forecast: { current: { temp: 61.4, code: 61, isDay: false } }, ...o });
const device = (state, spot) => {
  Object.defineProperty(navigator, 'permissions', { configurable: true, value: { query: async () => ({ state }) } });
  Object.defineProperty(navigator, 'geolocation', { configurable: true, value: { getCurrentPosition: vi.fn((ok, no) => (spot ? ok({ coords: spot }) : no({ code: 1 }))) } });
};
beforeEach(() => { localStorage.clear(); api.weatherHere.mockReset().mockResolvedValue(answer()); device('prompt', null); });
afterEach(cleanup);

it('shows the weather there now, says it in words, and opens the forecast - the browser is not made to ask', async () => {
  render(<WeatherMark />);
  const b = await screen.findByRole('button', { name: '61\u00b0, Light Rain in Temecula. Open the forecast' });
  expect(b.querySelector('svg').dataset.sky).toBe('rain');
  expect(navigator.geolocation.getCurrentPosition).not.toHaveBeenCalled();
  expect(api.weatherHere.mock.calls[0][0].lat).toBeUndefined();
  fireEvent.click(b);
  expect((await screen.findByRole('dialog')).textContent).toContain('This is the weather at your work site, Temecula.');
  device('prompt', { latitude: 33.1, longitude: -117.1 });
  fireEvent.click(screen.getByRole('button', { name: 'Use My Location' }));
  await waitFor(() => expect(api.weatherHere.mock.calls.at(-1)[0]).toMatchObject({ lat: 33.1, lon: -117.1 }));
});
it('uses the device when it is already allowed, but never while acting as someone', async () => {
  device('granted', { latitude: 33.1, longitude: -117.1 });
  render(<WeatherMark />);
  await waitFor(() => expect(api.weatherHere).toHaveBeenCalledWith(expect.objectContaining({ lat: 33.1 })));
  cleanup(); api.weatherHere.mockClear();
  render(<WeatherMark actingAs />);
  await waitFor(() => expect(api.weatherHere).toHaveBeenCalled());
  expect(api.weatherHere.mock.calls[0][0].lat).toBeUndefined();
});
it('draws nothing when the weather is not known', async () => {
  api.weatherHere.mockRejectedValue(new Error('down'));
  const { container } = render(<WeatherMark />);
  await waitFor(() => expect(container.innerHTML).toBe(''));
});
it('has a picture for every kind of sky', () => {
  expect([[0, 1], [0, 0], [2, 1], [1, 0], [3, 1], [45, 1], [53, 1], [65, 1], [81, 0], [75, 1], [86, 1], [95, 1], [99, 0], [null, 1]].map(([c, d]) => pictureOf(c, !!d)))
    .toEqual(['sun', 'moon', 'sunCloud', 'moonCloud', 'cloud', 'fog', 'drizzle', 'rain', 'rain', 'snow', 'snow', 'storm', 'storm', '']);
});
