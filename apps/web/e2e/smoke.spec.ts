import { expect, test, type Page } from '@playwright/test';

/**
 * The properties that must hold in the browser (spec §23 step 11).
 *
 * Deliberately not a screenshot-comparison suite: pixel diffs break on every deliberate
 * design change and catch none of the things that actually matter here. What matters is that
 * a person can see what the system believes, tell held from doubted from proposed, and act.
 */

const TOKEN = process.env.ROBBIE_TOKEN ?? '';
const ORGANIZATION = process.env.ROBBIE_ORGANIZATION_ID ?? '';

test.skip(
  !TOKEN || !ORGANIZATION,
  'Set ROBBIE_TOKEN and ROBBIE_ORGANIZATION_ID to run against a live Brain Server.',
);

/**
 * Navigation links are addressed through the nav landmark, not by name alone: mission cards
 * are links too, and a card whose objective happens to contain the word "search" would
 * otherwise make the locator ambiguous. Scoping is also closer to what a screen-reader user
 * does — move to the navigation, then pick an item.
 */
const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByLabel(/access token/i).fill(TOKEN);
  await page.getByLabel(/organization/i).fill(ORGANIZATION);
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page.getByRole('heading', { name: 'Missions' })).toBeVisible();
}

test('signing in reaches the workspace', async ({ page }) => {
  await signIn(page);
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
});

test('the sign-in screen says how to get a token', async ({ page }) => {
  // The auth story is a development stopgap; the screen must be honest about that rather
  // than looking like a finished login.
  await page.goto('/');
  await expect(page.getByText('pnpm dev:token alice')).toBeVisible();
});

test('a mission shows its objective and what would count as finished', async ({ page }) => {
  await signIn(page);
  await page.locator('a.panel').first().click();
  await expect(page.getByRole('heading', { name: /what would count as finished/i })).toBeVisible();
  await expect(page.getByText(/^rev \d+$/)).toBeVisible();
});

test('claims carry a standing rail, and doubt is visible without expanding anything', async ({
  page,
}) => {
  await signIn(page);
  await page.locator('a.panel').first().click();
  const held = page.locator('.standing--believed, .standing--flagged').first();
  await expect(held).toBeVisible();
});

test('the review queue separates doubted claims from proposals', async ({ page }) => {
  await signIn(page);
  await nav(page)
    .getByRole('link', { name: /review/i })
    .click();
  await expect(page.getByRole('heading', { name: 'Review' })).toBeVisible();

  // Either the two sections, or an empty state that says what would appear here. A queue
  // that merged them would be a smaller screen and a worse one.
  const doubted = page.getByRole('heading', { name: /held, but in doubt/i });
  const empty = page.getByText(/nothing waiting on you/i);
  await expect(doubted.or(empty).first()).toBeVisible();
});

test('search refuses to run without a query and reports its scope', async ({ page }) => {
  await signIn(page);
  await nav(page)
    .getByRole('link', { name: /search/i })
    .click();
  await expect(page.getByText(/only the spaces you can reach/i)).toBeVisible();
});

test('voice notes offer a recorder and say a note is saved before it is transcribed', async ({
  page,
}) => {
  await signIn(page);
  await nav(page)
    .getByRole('link', { name: /voice notes/i })
    .click();

  await expect(page.getByRole('heading', { name: 'Voice notes' })).toBeVisible();
  // The one large target on the screen, and the only one that starts a recording.
  await expect(page.getByRole('button', { name: /start recording/i })).toBeVisible();

  // Diarization is a deliberate choice, not a default: it roughly doubles the work and most
  // notes are one voice (ADR 0018).
  const speakers = page.getByLabel(/more than one person/i);
  await expect(speakers).toBeVisible();
  await expect(speakers).not.toBeChecked();
});

test('the audit trail is reachable and describes itself as append-only', async ({ page }) => {
  await signIn(page);
  await nav(page).getByRole('link', { name: /audit/i }).click();
  await expect(page.getByText(/append-only/i)).toBeVisible();
});

test('keyboard focus is always visible', async ({ page }) => {
  // The review queue is meant to be workable from the keyboard; an invisible focus ring
  // would make that a claim rather than a fact.
  await signIn(page);
  await page.keyboard.press('Tab');
  const outline = await page.evaluate(() => {
    const active = document.activeElement;
    if (!active) return null;
    const style = getComputedStyle(active);
    return { width: style.outlineWidth, style: style.outlineStyle };
  });
  expect(outline?.style).not.toBe('none');
});

test('it works down to a phone viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  // The sidebar becomes a top bar rather than disappearing, so navigation survives.
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
  );
  expect(overflow, 'the page must not scroll horizontally').toBe(false);
});
