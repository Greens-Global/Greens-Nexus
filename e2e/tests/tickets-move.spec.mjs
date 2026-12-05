// Tickets: whose move is it (Neil, 12/05/2026). One ticket walked through a
// desk person's day in a real browser: it shows in Mine, opens on the
// conversation, a reply is sent with Send and Wait (the ticket moves to
// Waiting and carries the day it comes back), and Resolve in the reply box
// closes it out - with no Done button anywhere on the way.
import { test, expect } from '@playwright/test';
import { openApp } from '../helpers.mjs';

const API = process.env.NEXUS_E2E_API || 'http://localhost:8000';

async function skipTour(page) {
  const skip = page.getByRole('button', { name: 'Skip', exact: true });
  if (await skip.count()) await skip.first().click().catch(() => {});
}

// A person on the Nexus People list (a ticket names only those). Already
// there on a rerun: the refusal is fine.
async function person(request, email, first, last) {
  await request.post(`${API}/hr/employees`, { data: { first_name: first, last_name: last, work_email: email, job_title: 'Site Manager' } });
}

async function fileTicket(request, subject) {
  const me = await (await request.get(`${API}/roles/me`)).json();
  const requester = 'e2e.requester@greensglobal.com';
  await person(request, me.email, 'Desk', 'Agent');
  await person(request, requester, 'Erin', 'Requester');
  const res = await request.post(`${API}/task-tickets`, {
    data: { subject, description: 'The keypad at Gate 2 does not light up.', requester_email: requester, assignee_email: me.email },
  });
  expect(res.ok()).toBeTruthy();
  return res.json();
}

const read = async (request, id) => {
  const all = await (await request.get(`${API}/task-tickets`)).json();
  return all.find((t) => t.id === id);
};

async function openFromMine(page, subject) {
  await page.goto('/tickets');
  await skipTour(page);
  const row = page.locator('.tk-move-row', { hasText: subject }).first();
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.click();
  await expect(page.getByTestId('ticket-composer')).toBeVisible({ timeout: 15_000 });
}

async function write(page, words) {
  const box = page.getByTestId('ticket-composer').locator('[contenteditable="true"]').first();
  await box.click();
  await page.keyboard.type(words);
}

test('a ticket is answered, waits and is resolved from the reply box', async ({ page, request }) => {
  const subject = `E2E Gate Keypad ${Date.now()}`;
  const ticket = await fileTicket(request, subject);
  await openApp(page);

  // The desk lands on Mine, and the ticket opens on its conversation.
  await openFromMine(page, subject);
  await expect(page.getByTestId('ticket-sentence')).toBeVisible();
  await expect(page.getByTestId('ticket-thread')).toContainText('The keypad at Gate 2 does not light up.');
  await expect(page.getByRole('button', { name: 'Done', exact: true })).toHaveCount(0);

  // A note for the desk never follows the switch to Reply: the box is empty
  // there, Send has nothing to send, and the note is still under its own mode.
  const composer = page.getByTestId('ticket-composer');
  await composer.getByRole('button', { name: /^Internal Note/ }).click();
  await write(page, 'Vendor quote is not approved yet.');
  await composer.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(composer.locator('[contenteditable="true"]').first()).toHaveText('');
  await expect(composer.getByRole('button', { name: /^Send/ }).last()).toBeDisabled();
  await expect(composer.getByRole('button', { name: /^Internal Note.*draft waiting/ })).toBeVisible();

  // Send and Wait: the reply goes out and the ticket waits, with a day to come back.
  await write(page, 'A technician is booked for tomorrow morning.');
  await page.getByTestId('ticket-composer').getByRole('button', { name: 'Send and Wait', exact: true }).click();
  await expect(page.getByTestId('ticket-thread')).toContainText('A technician is booked for tomorrow morning.', { timeout: 15_000 });
  await expect.poll(async () => (await read(request, ticket.id))?.status, { timeout: 15_000 }).toBe('waiting_user');
  const waiting = await read(request, ticket.id);
  expect(waiting.followUpAt).toBeTruthy();
  expect(new Date(waiting.followUpAt).getTime()).toBeGreaterThan(Date.now());
  // Only the reply went out; the note is still a note, waiting to be added.
  const said = await (await request.get(`${API}/task-tickets/${ticket.id}/comments`)).json();
  expect(said.map((c) => c.body).join(' ')).not.toContain('Vendor quote is not approved yet.');
  await composer.getByRole('button', { name: /^Internal Note/ }).click();
  await expect(composer.locator('[contenteditable="true"]').first()).toContainText('Vendor quote is not approved yet.');
  await composer.getByRole('button', { name: 'Add Note', exact: true }).click();
  await expect(page.getByTestId('ticket-thread')).toContainText('Vendor quote is not approved yet.', { timeout: 15_000 });

  // Back on the list it sits under Waiting and says when it returns.
  await page.goto('/tickets');
  const row = page.locator('.tk-move-row', { hasText: subject }).first();
  await expect(row).toBeVisible({ timeout: 20_000 });
  await expect(row).toContainText(/Back \d{2}\/\d{2}\/\d{4}/);

  // Resolve lives in the reply box: say what was done, and the ticket is resolved.
  await row.click();
  await expect(page.getByTestId('ticket-composer')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('ticket-composer').getByRole('button', { name: 'Resolve', exact: true }).first().click();
  await write(page, 'Replaced the keypad backlight.');
  await page.getByTestId('ticket-composer').locator('.tks-btn.is-primary').click();
  await expect.poll(async () => (await read(request, ticket.id))?.status, { timeout: 15_000 }).toBe('resolved');
  const done = await read(request, ticket.id);
  expect(done.followUpAt || '').toBe('');   // leaving the waiting states clears the day
});
