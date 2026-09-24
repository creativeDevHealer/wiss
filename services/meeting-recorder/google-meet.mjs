const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function visible(locator) { return locator.first().isVisible().catch(() => false); }

export async function inspectMeeting(page, ownName) {
  return page.evaluate(name => {
    const shown = e => !!(e.getClientRects().length && getComputedStyle(e).visibility !== "hidden");
    const buttons = [...document.querySelectorAll('button,[role="button"]')].filter(shown);
    const labels = buttons.map(e => e.getAttribute("aria-label") || e.textContent || "");
    const inMeeting = labels.some(s => /^Leave call\b/i.test(s));
    const text = document.body.innerText;
    const blocked = /You can't join this (?:video )?call|Your request to join was denied|You were denied|You can't join this meeting/i.test(text);
    const ended = /You've left the meeting|You left the meeting|The meeting has ended|You've been removed|You were removed/i.test(text);
    const waiting = /Asking to be let in|Someone in the meeting should let you in soon|Wait for someone to let you in|Waiting for the host/i.test(text);
    const challenge = !!document.querySelector('iframe[src*="recaptcha"],iframe[src*="hcaptcha"]') || /verify (?:that )?you(?:'re| are) (?:a )?human/i.test(text);
    const participants = [];
    for (const el of document.querySelectorAll('[data-participant-id]')) {
      const id = el.getAttribute("data-participant-id");
      if (el.getAttribute("data-is-local-participant") === "true") continue;
      const label = el.getAttribute("data-participant-name") || el.querySelector('[data-self-name]')?.getAttribute("data-self-name") || el.querySelector('[data-participant-name]')?.getAttribute("data-participant-name") || el.querySelector('[data-participant-name]')?.textContent;
      if (id && label?.trim() && !/^you$/i.test(label.trim()) && label.trim() !== name && !participants.some(p => p.id === id)) participants.push({ id, name: label.trim().slice(0, 200) });
    }
    // Read the total, not the visible tile count (tiles disappear when people are off-screen).
    let count = null;
    for (const button of buttons) {
      const label = button.getAttribute("aria-label") || "";
      const match = label.match(/(?:participants|people)\s*\(?\s*(\d+)|(?:\b)(\d+)\s*(?:participants|people)/i);
      if (match) count = Number(match[1] || match[2]);
      if (/^People\b|^Show everyone\b|^Participants\b/i.test(label)) {
        const number = (button.innerText || "").match(/\b\d+\b/);
        if (number) count = Number(number[0]);
      }
    }
    // Chat content must not be able to impersonate an admission/ended screen.
    return { inMeeting, blocked: !inMeeting && blocked, ended: !inMeeting && ended, waiting: !inMeeting && waiting, challenge: !inMeeting && challenge, participants, count };
  }, ownName);
}

export async function joinMeeting(page, job, update, stopped, timeoutSeconds) {
  await page.goto(`${job.joinUrl}?hl=en`, { waitUntil: "domcontentloaded", timeout: 60000 });
  const deadline = Date.now() + timeoutSeconds * 1000;
  let asked = false;
  while (Date.now() < deadline && !stopped()) {
    const status = await inspectMeeting(page, job.displayName);
    if (status.inMeeting) return true;
    if (status.blocked) throw new Error("not_admitted");
    if (status.challenge) throw new Error("verification_required");
    if (status.ended) throw new Error("invalid_join_url");
    if (status.waiting) {
      if (job.state !== "waiting_room") await update({ state: "waiting_room" });
      await delay(1000); continue;
    }
    const microphone = page.getByRole("button", { name: /^Turn off microphone/ });
    if (await visible(microphone)) await microphone.first().click({ timeout: 3000 });
    const noDevices = page.getByRole("button", { name: /^(Continue without microphone and camera|Continue without audio and video|Got it)$/i });
    if (await visible(noDevices)) await noDevices.first().click({ timeout: 3000 });
    const name = page.getByRole("textbox", { name: /Your name/i });
    if (await visible(name)) await name.first().fill(job.displayName);
    const join = page.getByRole("button", { name: /^(Ask to join|Join now|Join meeting)$/i });
    if (!asked && await visible(join)) {
      await join.first().click({ timeout: 5000 });
      asked = true;
    }
    await delay(1000);
  }
  if (!stopped()) throw new Error("join_timeout");
  return false;
}

export async function sendChat(page, text) {
  const toggle = page.getByRole("button", { name: /Chat with everyone|Chat with all participants|In-call messages|Open chat/i });
  let input = page.getByRole("textbox", { name: /Send a message/i });
  try {
    if (!await visible(input)) {
      if (!await visible(toggle)) return false;
      await toggle.first().click({ timeout: 3000 });
    }
    await input.first().waitFor({ state: "visible", timeout: 4000 });
    await input.first().fill(text);
    await input.first().press("Enter");
    await delay(300);
    const submitted = await input.first().inputValue() === "";
    const close = page.getByRole("button", { name: /^(Close|Close chat)$/i });
    if (await visible(close)) await close.first().click({ timeout: 1000 });
    return submitted;
  } catch { return false; }
}

export async function setTiledLayout(page) {
  try {
    const menu = page.getByRole("button", { name: /^More options$/i });
    if (!await visible(menu)) return false;
    await menu.first().click({ timeout: 2000 });
    const layout = page.getByRole("menuitem", { name: /Change layout/i });
    if (!await visible(layout)) { await page.keyboard.press("Escape"); return false; }
    await layout.first().click({ timeout: 2000 });
    const tiled = page.getByRole("radio", { name: /^Tiled$/i });
    if (!await visible(tiled)) { await page.keyboard.press("Escape"); return false; }
    await tiled.first().click({ timeout: 2000 });
    await page.keyboard.press("Escape");
    return true;
  } catch { await page.keyboard.press("Escape").catch(() => {}); return false; }
}
