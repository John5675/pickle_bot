#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import dotenv from "dotenv";
import { chromium } from "playwright";

dotenv.config({ quiet: true });

const clubUrl = process.env.CLUB_URL?.trim() || "https://agapetennis.clubautomation.com";
const reserveUrl =
  process.env.RESERVE_URL?.trim() ||
  new URL("/event/reserve-court-new", clubUrl).toString();
const storageStatePath = path.resolve(
  process.cwd(),
  process.env.STORAGE_STATE_PATH?.trim() || "playwright/.auth/state.json",
);

function log(message) {
  console.log(`[save-session] ${message}`);
}

async function main() {
  const browser = await chromium.launch({
    headless: false,
    slowMo: 50,
  });

  const context = await browser.newContext({
    viewport: { width: 1440, height: 1100 },
  });

  const page = await context.newPage();

  log(`Opening ${reserveUrl}`);
  await page.goto(reserveUrl, { waitUntil: "domcontentloaded" });

  log("Log in manually. The script saves cookies once the reserve page or member home is available.");
  await page.waitForFunction(
    () =>
      !document.querySelector("#caSignInLoginForm") &&
      (window.location.pathname.startsWith("/member") ||
        window.location.pathname.startsWith("/event/reserve-court-new") ||
        Boolean(document.querySelector("#menu_reserve_a_court")) ||
        Boolean(document.querySelector("#reserve-court-filter"))),
    { timeout: 0 },
  );

  await fs.mkdir(path.dirname(storageStatePath), { recursive: true });
  await context.storageState({ path: storageStatePath });

  log(`Saved storage state to ${storageStatePath}`);
  await browser.close();
}

main().catch(async (error) => {
  console.error(`[save-session] ${error instanceof Error ? error.stack : String(error)}`);
  process.exitCode = 1;
});
