import { expect, test, type Page } from '@playwright/test';
import { CHANGESET, FOLDERS, stubScript } from './bridge-stub';

/**
 * What must hold in the desktop window (spec §2.2, §17.4).
 *
 * The through-line is that this app can see part of one computer, and a person must always be
 * able to tell which part and what it may do there. Most of these tests are that property in
 * different places.
 */

async function boot(page: Page, folders = FOLDERS, changeset = CHANGESET) {
  await page.addInitScript(stubScript({ folders, changeset }));
}

test.beforeEach(async ({ page }) => {
  await boot(page);
});

test('the navigation separates the brain from this computer', async ({ page }) => {
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Main' });

  await expect(nav.getByText('The brain')).toBeVisible();
  await expect(nav.getByText('This computer')).toBeVisible();
  await expect(nav.getByRole('link', { name: /missions/i })).toBeVisible();
  await expect(nav.getByRole('link', { name: /folders/i })).toBeVisible();
});

test('authorised folders state what can be reached and what cannot', async ({ page }) => {
  await page.goto('/#/bridge');

  await expect(page.getByRole('heading', { name: 'Authorised folders' })).toBeVisible();
  // The §17.4 promise, rendered from what the bridge actually enforces rather than restated.
  await expect(page.getByText(/nothing else on this computer/i)).toBeVisible();

  // Grants are shown in full, including the ones not given: an absent capability has to be
  // visible, or the grant list reads as a feature list.
  const archive = page.locator('.folder', { hasText: 'archive' });
  await expect(archive.getByRole('button', { name: 'Read' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(archive.getByRole('button', { name: 'Capture' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
});

/**
 * The boundary, asserted from the interface's side: authorising a folder passes no path, and
 * the whole surface the WebView can reach carries none. If a `path` argument ever comes back,
 * this fails — which is the point, because the Rust test suite cannot see what the interface
 * chooses to send.
 */
test('the interface cannot name a folder', async ({ page }) => {
  await page.goto('/#/bridge');
  await page.getByRole('button', { name: /authorise a folder/i }).click();

  const calls = await page.evaluate(
    () =>
      (window as unknown as { __BRIDGE_CALLS__: { command: string; args: unknown }[] })
        .__BRIDGE_CALLS__,
  );

  const authorise = calls.filter((call) => call.command === 'vault_authorize');
  expect(authorise.length).toBe(1);
  expect(authorise[0]?.args).toEqual({});

  const serialised = JSON.stringify(calls);
  expect(serialised).not.toContain('/home/');
  expect(serialised).not.toContain('vault_add');
});

test('a folder that has moved says so instead of failing later', async ({ page }) => {
  await page.goto('/#/bridge');
  const missing = page.locator('.folder', { hasText: 'external-drive' });
  await expect(missing).toHaveClass(/folder--absent/);
  await expect(missing.getByText(/no longer where it was authorised/i)).toBeVisible();
});

/** Escalation is a request to Rust, which confirms it natively. Dismissing it changes nothing. */
test('a dismissed escalation leaves the grant untouched and shows no error', async ({ page }) => {
  await page.addInitScript(`
    const original = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = (command, args) => {
      if (command === 'vault_set_grants') return Promise.reject('cancelled');
      return original(command, args);
    };
  `);
  await page.goto('/#/bridge');

  const archive = page.locator('.folder', { hasText: 'archive' });
  await archive.getByRole('button', { name: 'Capture' }).click();

  await expect(archive.getByRole('button', { name: 'Capture' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  // A dismissal is not a failure. The sentinel Rust returns must never surface as an error
  // note — the page's only `.error` here belongs to the folder that has moved.
  await expect(page.getByText(/cancelled/i)).toHaveCount(0);
  await expect(archive.locator('.error')).toHaveCount(0);
});

test('every file standing is carried by the same rail as a claim', async ({ page }) => {
  await page.goto('/#/bridge/folder-notes');

  const changed = page.locator('.ledger__row', { hasText: 'lundqvist' });
  const untaken = page.locator('.ledger__row', { hasText: 'thermal-runaway' });
  const held = page.locator('.ledger__row', { hasText: 'battery-chemistry' });
  const gone = page.locator('.ledger__row', { hasText: 'scratch.md' });

  // The mapping in file-standing.ts, asserted rather than assumed: a changed file wears the
  // same dashed rail a doubted claim does, because it is the same statement about it.
  await expect(changed).toHaveClass(/standing--flagged/);
  await expect(untaken).toHaveClass(/standing--proposed/);
  await expect(held).toHaveClass(/standing--believed/);
  await expect(gone).toHaveClass(/standing--retracted/);
});

test('scanning says plainly that nothing has been sent', async ({ page }) => {
  await page.goto('/#/bridge/folder-notes');
  await expect(
    page.getByText(/digests computed on this computer; nothing has been sent/i),
  ).toBeVisible();
  // The counts have to add up, or a file missing from the list looks like a bug.
  await expect(page.getByText(/not offered: 2 too large, 1 not text/i)).toBeVisible();
});

test('files that cannot be captured cannot be selected, and say why', async ({ page }) => {
  await page.goto('/#/bridge/folder-notes');

  await expect(page.getByLabel('Select assets/spectrogram.png')).toBeDisabled();
  await expect(page.getByText(/only text capture is implemented/i)).toBeVisible();
  await expect(page.getByLabel('Select inbox/scratch.md')).toBeDisabled();
});

test('the disclosure bar names what is being sent and where', async ({ page }) => {
  await page.goto('/#/bridge/folder-notes');
  await page.getByLabel('Select inbox/thermal-runaway.md').check();

  const bar = page.locator('.disclose');
  await expect(bar).toContainText('Send 1 file');
  // Destination, not just count. This is the last screen before the bytes leave.
  await expect(bar).toContainText('Engineering');
  await expect(bar).toContainText('127.0.0.1:8080');
});

test('a folder without the capture grant offers no way to capture', async ({ page }) => {
  await page.goto('/#/bridge/folder-archive');

  await expect(page.getByLabel('Select inbox/thermal-runaway.md')).toBeDisabled();
  await expect(page.locator('.disclose')).toHaveCount(0);
  await expect(page.getByText(/authorised for reading only/i)).toBeVisible();
});

test('capturing a file the brain already holds is reported as a replay', async ({ page }) => {
  await page.goto('/#/bridge/folder-notes');
  await page.getByLabel('Select inbox/thermal-runaway.md').check();
  await page.getByLabel('Select reference/battery-chemistry.md').check();
  await page.getByRole('button', { name: 'Capture' }).click();

  // §10.4: a repeated client_command_id returns the original result. Saying so is what stops
  // someone capturing twice "to be sure" and believing they made two pieces of evidence.
  await expect(page.getByText(/2 of 2 sent/i)).toBeVisible();
  await expect(
    page.getByText(/1 had already been captured and were not duplicated/i),
  ).toBeVisible();
});

test('an authorised repository shows its branch and working-tree state', async ({ page }) => {
  await page.goto('/#/bridge/folder-repo');
  await expect(page.locator('.git__branch')).toHaveText('main');
  await expect(page.getByText(/1 uncommitted change/i)).toBeVisible();
});

test('previewing a file keeps it in the window', async ({ page }) => {
  await page.goto('/#/bridge/folder-notes');
  await page
    .locator('.ledger__row', { hasText: 'thermal-runaway' })
    .getByRole('button', { name: 'Preview' })
    .click();

  await expect(page.locator('.preview')).toContainText('Plating suspected');
});

test('keyboard focus is always visible', async ({ page }) => {
  await page.goto('/#/bridge');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');

  const outline = await page.evaluate(() => {
    const active = document.activeElement;
    if (!active) return null;
    const style = getComputedStyle(active);
    return { width: style.outlineWidth, style: style.outlineStyle };
  });

  expect(outline).not.toBeNull();
  expect(outline?.style).not.toBe('none');
  expect(parseFloat(outline?.width ?? '0')).toBeGreaterThan(0);
});

test('a voice note is playable and its transcript names the voices and the moments', async ({
  page,
}) => {
  await page.goto('/#/voice');

  const transcribed = page.locator('.note').filter({ hasText: 'Plating hypothesis' });
  await transcribed.getByRole('button', { name: /plating hypothesis/i }).click();

  // The recording reaches the player as an object URL built from bytes fetched through the
  // bridge — never as a src the WebView could only load if it held the credential itself.
  const player = transcribed.locator('audio');
  await expect(player).toHaveAttribute('src', /^blob:/);

  await expect(transcribed.getByText('Voice 1')).toBeVisible();
  await expect(transcribed.getByText('Voice 2')).toBeVisible();
  // Timestamps are controls, not furniture: they seek.
  await expect(transcribed.getByRole('button', { name: '0:04' })).toBeEnabled();
});

test('a note still being transcribed says so instead of hiding', async ({ page }) => {
  await page.goto('/#/voice');

  const waiting = page.locator('.note').filter({ hasText: 'Quick reminder' });
  // Durable and playable before a single word exists. Hiding it until the transcript lands
  // would make a saved note look lost.
  await expect(waiting.getByText(/transcribing/i)).toBeVisible();
});

test('asking for speaker labels is a deliberate choice, not a default', async ({ page }) => {
  await page.goto('/#/voice');
  // Diarization roughly doubles the work and most notes are one voice (ADR 0018).
  await expect(page.getByLabel(/more than one person/i)).not.toBeChecked();
});
