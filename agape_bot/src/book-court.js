#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import dotenv from "dotenv";
import { chromium } from "playwright";

dotenv.config({ quiet: true });

const DEFAULT_CLUB_URL = "https://agapetennis.clubautomation.com";
const DEFAULT_RESERVE_PATH = "/event/reserve-court-new";

function log(message) {
  console.log(`[book-court] ${message}`);
}

function parseBoolean(value, fallback = false) {
  if (value == null || value === "") {
    return fallback;
  }

  return /^(1|true|yes|on)$/i.test(String(value).trim());
}

function parseInteger(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseCsvList(value) {
  return String(value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function fileExists(filePath) {
  return fs
    .access(filePath)
    .then(() => true)
    .catch(() => false);
}

function normalizeLabel(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normalizeTimeKey(value) {
  const input = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase()
    .replace(/\.(?=[AP]M$)/g, "");

  const match = input.match(/^(\d{1,2})(?::(\d{2}))?\s*([AP]M)$/);
  if (!match) {
    return input;
  }

  const [, hourText, minuteText = "00", meridiem] = match;
  return `${Number.parseInt(hourText, 10)}:${minuteText.padStart(2, "0")} ${meridiem}`;
}

function formatTimeLabel(value) {
  return normalizeTimeKey(value);
}

function parseTimeOfDay(value, label) {
  const raw = String(value ?? "").trim();
  if (!raw) {
    throw new Error(`Missing ${label}.`);
  }

  let match = raw.match(/^(\d{1,2}):(\d{2})$/);
  if (match) {
    const hour = Number.parseInt(match[1], 10);
    const minute = Number.parseInt(match[2], 10);
    if (hour > 23 || minute > 59) {
      throw new Error(`Invalid ${label}: ${raw}`);
    }
    return { hour, minute };
  }

  match = raw.toUpperCase().replace(/\s+/g, " ").match(/^(\d{1,2})(?::(\d{2}))?\s*([AP]M)$/);
  if (!match) {
    throw new Error(`Invalid ${label}: ${raw}`);
  }

  let hour = Number.parseInt(match[1], 10);
  const minute = Number.parseInt(match[2] ?? "00", 10);
  if (hour < 1 || hour > 12 || minute > 59) {
    throw new Error(`Invalid ${label}: ${raw}`);
  }

  const meridiem = match[3];
  if (meridiem === "AM") {
    hour = hour % 12;
  } else {
    hour = (hour % 12) + 12;
  }

  return { hour, minute };
}

function makeDateOnly(year, month, day) {
  return new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
}

function parseDateOnly(value, label) {
  const raw = String(value ?? "").trim();
  if (!raw) {
    throw new Error(`Missing ${label}.`);
  }

  let match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) {
    return makeDateOnly(
      Number.parseInt(match[1], 10),
      Number.parseInt(match[2], 10),
      Number.parseInt(match[3], 10),
    );
  }

  match = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (match) {
    return makeDateOnly(
      Number.parseInt(match[3], 10),
      Number.parseInt(match[1], 10),
      Number.parseInt(match[2], 10),
    );
  }

  throw new Error(`Unsupported ${label}: ${raw}`);
}

function addDays(date, days) {
  const next = new Date(date.getTime());
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

function formatDateForForm(date) {
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const year = String(date.getUTCFullYear());
  return `${month}/${day}/${year}`;
}

function formatDateIso(date) {
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const year = String(date.getUTCFullYear());
  return `${year}-${month}-${day}`;
}

function formatInstant(date, timeZone) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  }).format(date);
}

function dedupeStrings(values) {
  return [...new Set(values.filter(Boolean))];
}

function getTimeZoneParts(date, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });

  const parts = Object.fromEntries(
    formatter
      .formatToParts(date)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );

  return {
    year: Number.parseInt(parts.year, 10),
    month: Number.parseInt(parts.month, 10),
    day: Number.parseInt(parts.day, 10),
    hour: Number.parseInt(parts.hour, 10),
    minute: Number.parseInt(parts.minute, 10),
    second: Number.parseInt(parts.second, 10),
  };
}

function zonedDateTimeToUtc(dateOnly, timeOfDay, timeZone) {
  let guess = new Date(
    Date.UTC(
      dateOnly.getUTCFullYear(),
      dateOnly.getUTCMonth(),
      dateOnly.getUTCDate(),
      timeOfDay.hour,
      timeOfDay.minute,
      0,
    ),
  );

  for (let index = 0; index < 6; index += 1) {
    const actual = getTimeZoneParts(guess, timeZone);
    const desiredMinuteIndex =
      Date.UTC(
        dateOnly.getUTCFullYear(),
        dateOnly.getUTCMonth(),
        dateOnly.getUTCDate(),
        timeOfDay.hour,
        timeOfDay.minute,
        0,
      ) / 60000;
    const actualMinuteIndex =
      Date.UTC(
        actual.year,
        actual.month - 1,
        actual.day,
        actual.hour,
        actual.minute,
        actual.second,
      ) / 60000;

    const deltaMinutes = desiredMinuteIndex - actualMinuteIndex;
    if (deltaMinutes === 0) {
      return guess;
    }

    guess = new Date(guess.getTime() + deltaMinutes * 60_000);
  }

  return guess;
}

async function sleep(ms) {
  let remaining = ms;
  while (remaining > 0) {
    const chunk = Math.min(remaining, 60_000);
    await new Promise((resolve) => setTimeout(resolve, chunk));
    remaining -= chunk;
  }
}

function listOptionLabels(options) {
  return options
    .map((option) => option.text)
    .filter(Boolean)
    .join(", ");
}

function findOption(options, desired, label) {
  if (!desired) {
    return null;
  }

  const target = normalizeLabel(desired);
  const byExactText = options.find((option) => normalizeLabel(option.text) === target);
  if (byExactText) {
    return byExactText;
  }

  const byValue = options.find((option) => String(option.value) === String(desired));
  if (byValue) {
    return byValue;
  }

  const byContains = options.find((option) => normalizeLabel(option.text).includes(target));
  if (byContains) {
    return byContains;
  }

  throw new Error(`Could not find ${label} "${desired}". Available options: ${listOptionLabels(options)}`);
}

function getSelectedOption(options) {
  return options.find((option) => option.selected) ?? options.find((option) => option.value !== "") ?? null;
}

function buildSearchPayload({
  userId,
  token,
  currentGuestCount,
  componentValue,
  clubValue,
  locationValue,
  surfaceValue,
  courtValue,
  hostValue,
  date,
  intervalMinutes,
}) {
  return {
    "reservation-list-page": "1",
    user_id: String(userId),
    event_member_token_reserve_court: String(token),
    current_guest_count: String(currentGuestCount),
    component: String(componentValue),
    club: String(clubValue),
    location: String(locationValue),
    surface: String(surfaceValue),
    court: String(courtValue),
    host: String(hostValue),
    date: formatDateForForm(date),
    interval: String(intervalMinutes),
    timeFrom: "0",
    timeTo: "0",
    "time-reserve": "",
    "location-reserve": "",
    "surface-reserve": "",
    courtsnotavailable: "",
    "join-waitlist-case": "0",
  };
}

function buildPreviewPayload(searchPayload, searchResult, slot) {
  const payload = {
    ...searchPayload,
    event_member_token_reserve_court:
      searchResult.hidden.token || searchPayload.event_member_token_reserve_court,
    current_guest_count: searchResult.hidden.currentGuestCount || searchPayload.current_guest_count,
    courtsnotavailable: searchResult.hidden.courtsNotAvailable ?? "",
    "join-waitlist-case": searchResult.hidden.joinWaitlistCase ?? "1",
    "time-reserve": String(slot.timeValue),
    "location-reserve": String(slot.locationValue),
    "surface-reserve": String(slot.surfaceValue),
  };

  for (let index = 1; index <= Math.max(searchResult.guestFieldCount, 0); index += 1) {
    payload[`add-new-child-to-guest_${index}`] = "";
  }

  return payload;
}

function extractCourtNumber(courtName) {
  const match = String(courtName ?? "").match(/\bcourt\s+(\d+)\b/i);
  return match ? String(Number.parseInt(match[1], 10)) : "";
}

function getCourtPriorityIndex(slot, courtPriorities) {
  if (!courtPriorities.length) {
    return Number.POSITIVE_INFINITY;
  }

  const courtName = normalizeLabel(slot.courtName);
  const courtNumber = extractCourtNumber(slot.courtName);

  for (let index = 0; index < courtPriorities.length; index += 1) {
    const priority = courtPriorities[index];
    const normalizedPriority = normalizeLabel(priority);
    if ((courtNumber && priority === courtNumber) || normalizedPriority === courtName) {
      return index;
    }
  }

  return Number.POSITIVE_INFINITY;
}

function chooseSlot(slots, preferredTimes, courtPriorities = []) {
  const preferences = preferredTimes.map((value) => normalizeTimeKey(value)).filter(Boolean);

  for (const preferredTime of preferences) {
    const matches = slots
      .map((slot, index) => ({
        slot,
        index,
        courtPriorityIndex: getCourtPriorityIndex(slot, courtPriorities),
      }))
      .filter((entry) => normalizeTimeKey(entry.slot.timeText) === preferredTime)
      .sort((left, right) => {
        const leftRank = left.courtPriorityIndex;
        const rightRank = right.courtPriorityIndex;

        if (Number.isFinite(leftRank) || Number.isFinite(rightRank)) {
          if (!Number.isFinite(leftRank)) {
            return 1;
          }
          if (!Number.isFinite(rightRank)) {
            return -1;
          }
          if (leftRank !== rightRank) {
            return leftRank - rightRank;
          }
        }

        return left.index - right.index;
      });

    if (matches.length > 0) {
      return {
        slot: matches[0].slot,
        matchedTime: preferredTime,
        matchedCourtPriorityIndex: matches[0].courtPriorityIndex,
      };
    }
  }

  return null;
}

function summarizeAvailableTimes(slots) {
  const byTime = new Map();

  for (const slot of slots) {
    const key = normalizeTimeKey(slot.timeText);
    const entry = byTime.get(key) ?? { label: formatTimeLabel(slot.timeText), count: 0 };
    entry.count += 1;
    byTime.set(key, entry);
  }

  return [...byTime.values()]
    .sort((left, right) => left.label.localeCompare(right.label, "en-US", { numeric: true }))
    .map((entry) => `${entry.label} (${entry.count})`)
    .join(", ");
}

async function ensureLoggedIn(page, context, config) {
  await page.goto(config.reserveUrl, {
    waitUntil: "domcontentloaded",
    timeout: config.navigationTimeoutMs,
  });

  const loggedIn = await page.evaluate(() => Boolean(document.querySelector("#reserve-court-filter")));
  if (loggedIn) {
    return;
  }

  const loginFormVisible = await page.evaluate(() => Boolean(document.querySelector("#caSignInLoginForm")));
  if (!loginFormVisible) {
    throw new Error(`Could not reach the reserve page. Current URL: ${page.url()}`);
  }

  if (!config.username || !config.password) {
    throw new Error(
      `Login is required but CLUB_USERNAME / CLUB_PASSWORD are not set. You can also run npm run save-session and reuse ${config.storageStatePath}.`,
    );
  }

  log("Saved session is missing or expired. Logging in with credentials.");
  await page.fill("#login", config.username);
  await page.fill("#password", config.password);
  await page.click("#loginButton");

  await page.waitForFunction(() => !document.querySelector("#caSignInLoginForm"), {
    timeout: config.navigationTimeoutMs,
  });

  await page.goto(config.reserveUrl, {
    waitUntil: "domcontentloaded",
    timeout: config.navigationTimeoutMs,
  });
  await page.waitForFunction(() => Boolean(document.querySelector("#reserve-court-filter")), {
    timeout: config.navigationTimeoutMs,
  });

  await fs.mkdir(path.dirname(config.storageStatePath), { recursive: true });
  await context.storageState({ path: config.storageStatePath });
  log(`Saved refreshed session to ${config.storageStatePath}`);
}

async function getReservePageState(page) {
  return page.evaluate(() => {
    const text = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
    const optionsFor = (selector) =>
      [...document.querySelectorAll(`${selector} option`)].map((option) => ({
        value: option.value,
        text: text(option.textContent),
        selected: option.selected,
      }));

    return {
      hidden: {
        userId: document.querySelector('input[name="user_id"]')?.value ?? "",
        token: document.querySelector("#event_member_token_reserve_court")?.value ?? "",
        currentGuestCount: document.querySelector("#current_guest_count")?.value ?? "0",
      },
      options: {
        component: optionsFor("#component"),
        club: optionsFor("#club"),
        location: optionsFor("#location"),
        surface: optionsFor("#surface"),
        court: optionsFor("#court"),
        host: optionsFor("#host"),
      },
      selected: {
        component: document.querySelector("#component")?.value ?? "",
        club: document.querySelector("#club")?.value ?? "",
        location: document.querySelector("#location")?.value ?? "",
        surface: document.querySelector("#surface")?.value ?? "",
        court: document.querySelector("#court")?.value ?? "",
        host: document.querySelector("#host")?.value ?? "",
      },
    };
  });
}

async function postSearch(page, reserveUrl, payload) {
  return page.evaluate(
    async ({ reserveUrl: reserveUrlArg, payload: payloadArg }) => {
      const text = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
      const optionsFor = (doc, selector) =>
        [...doc.querySelectorAll(`${selector} option`)].map((option) => ({
          value: option.value,
          text: text(option.textContent),
          selected: option.selected,
        }));

      const response = await fetch(`${reserveUrlArg}?ajax=true`, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
          "x-requested-with": "XMLHttpRequest",
        },
        body: new URLSearchParams(payloadArg).toString(),
      });

      const html = await response.text();
      const doc = new DOMParser().parseFromString(html, "text/html");

      const slots = [...doc.querySelectorAll("#times-to-reserve td")].flatMap((cell) => {
        const courtName = text(cell.querySelector("b")?.textContent);
        return [...cell.querySelectorAll("a[t][l][s]")].map((link) => ({
          courtName,
          timeText: text(link.textContent),
          timeValue: link.getAttribute("t") ?? "",
          locationValue: link.getAttribute("l") ?? "",
          surfaceValue: link.getAttribute("s") ?? "",
        }));
      });

      return {
        status: response.status,
        html,
        slots,
        guestFieldCount: doc.querySelectorAll('input[name^="add-new-child-to-guest_"]').length,
        hidden: {
          token:
            doc.querySelector("#event_member_token_reserve_court")?.value ??
            payloadArg.event_member_token_reserve_court ??
            "",
          currentGuestCount:
            doc.querySelector("#current_guest_count")?.value ?? payloadArg.current_guest_count ?? "0",
          joinWaitlistCase: doc.querySelector("#join-waitlist-case")?.value ?? "0",
          courtsNotAvailable: doc.querySelector(".courtsnotavailable")?.value ?? "",
        },
        options: {
          location: optionsFor(doc, "#location"),
          surface: optionsFor(doc, "#surface"),
          court: optionsFor(doc, "#court"),
          host: optionsFor(doc, "#host"),
        },
        selected: {
          location: doc.querySelector("#location")?.value ?? "",
          surface: doc.querySelector("#surface")?.value ?? "",
          court: doc.querySelector("#court")?.value ?? "",
          host: doc.querySelector("#host")?.value ?? "",
        },
        message:
          text(doc.querySelector(".times-to-reserve-container.search-notify")?.textContent) ||
          text(doc.querySelector(".messages")?.textContent),
        excerpt: text(doc.body?.textContent).slice(0, 2000),
      };
    },
    { reserveUrl, payload },
  );
}

async function applyReserveFragment(page, html) {
  await page.evaluate((markup) => {
    const parser = new DOMParser();
    const doc = parser.parseFromString(markup, "text/html");
    const nextRoot = doc.querySelector("#reserve-court-new");
    const currentRoot = document.querySelector("#reserve-court-new");

    if (!nextRoot || !currentRoot) {
      return;
    }

    currentRoot.replaceWith(nextRoot);
  }, html);
}

async function postPreview(page, reserveDoUrl, payload) {
  return page.evaluate(
    async ({ reserveDoUrl: reserveDoUrlArg, payload: payloadArg }) => {
      const text = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

      const response = await fetch(`${reserveDoUrlArg}?ajax=true`, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
          "x-requested-with": "XMLHttpRequest",
        },
        body: new URLSearchParams(payloadArg).toString(),
      });

      const html = await response.text();
      const doc = new DOMParser().parseFromString(html, "text/html");
      const popup = doc.querySelector("#confirm-reservation-popup");
      const rows = popup
        ? [...popup.querySelectorAll("th")].map((header) => {
            const valueCell = header.parentElement?.querySelector("td");
            return {
              label: text(header.textContent).replace(/:$/, ""),
              value: text(valueCell?.textContent),
            };
          })
        : [];
      const invoices = popup
        ? [...popup.querySelectorAll(".userbox")].map((box) => ({
            name: text(box.querySelector(".title")?.textContent),
            lines: [...box.querySelectorAll("div")]
              .map((element) => text(element.textContent))
              .filter(Boolean),
          }))
        : [];

      return {
        status: response.status,
        html,
        hasPopup: Boolean(popup),
        confirmAvailable: html.includes("reserveCourtConfirm"),
        availabilityOverrideAvailable: html.includes("reserveUserConfirm"),
        rows,
        invoices,
        excerpt: text(doc.body?.textContent).slice(0, 2000),
      };
    },
    { reserveDoUrl, payload },
  );
}

async function postConfirmation(page, reserveDoUrl, payload, extraFields = {}) {
  return page.evaluate(
    async ({ reserveDoUrl: reserveDoUrlArg, payload: payloadArg, extraFields: extraFieldsArg }) => {
      const text = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
      const body = new URLSearchParams({
        ...payloadArg,
        ...extraFieldsArg,
      }).toString();

      const response = await fetch(`${reserveDoUrlArg}?ajax=true`, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
          "x-requested-with": "XMLHttpRequest",
        },
        body,
      });

      const html = await response.text();
      const doc = new DOMParser().parseFromString(html, "text/html");

      return {
        status: response.status,
        hasPopup: Boolean(doc.querySelector("#confirm-reservation-popup")),
        availabilityOverrideAvailable: html.includes("reserveUserConfirm"),
        excerpt: text(doc.body?.textContent).slice(0, 2000),
      };
    },
    { reserveDoUrl, payload, extraFields },
  );
}

async function renderPreviewOverlay(page, html) {
  await page.evaluate((markup) => {
    const existing = document.querySelector("#codex-preview-overlay");
    existing?.remove();

    const overlay = document.createElement("div");
    overlay.id = "codex-preview-overlay";
    overlay.style.position = "fixed";
    overlay.style.inset = "24px";
    overlay.style.zIndex = "2147483647";
    overlay.style.background = "rgba(255,255,255,0.98)";
    overlay.style.border = "2px solid #333";
    overlay.style.borderRadius = "12px";
    overlay.style.padding = "24px";
    overlay.style.overflow = "auto";
    overlay.style.boxShadow = "0 12px 40px rgba(0,0,0,0.25)";

    const closeButton = document.createElement("button");
    closeButton.type = "button";
    closeButton.textContent = "Close Preview Overlay";
    closeButton.style.position = "sticky";
    closeButton.style.top = "0";
    closeButton.style.float = "right";
    closeButton.style.marginBottom = "16px";
    closeButton.style.padding = "8px 12px";
    closeButton.style.cursor = "pointer";
    closeButton.addEventListener("click", () => overlay.remove());

    const content = document.createElement("div");
    content.innerHTML = markup;

    overlay.append(closeButton, content);
    document.body.appendChild(overlay);
    window.scrollTo({ top: 0, behavior: "auto" });
  }, html);
}

function printHelp() {
  console.log(`Usage: npm run book

Environment:
  CLUB_URL                 Base club URL. Default: ${DEFAULT_CLUB_URL}
  RESERVE_URL              Full reserve page URL. Default: ${DEFAULT_CLUB_URL}${DEFAULT_RESERVE_PATH}
  STORAGE_STATE_PATH       Saved Playwright storage state path.
  CLUB_USERNAME            Username for scripted login.
  CLUB_PASSWORD            Password for scripted login.
  BOOK_DEPARTMENT          Reservation type. Default: Pickleball
  BOOK_CLUB                "Where" value. Default: Fountain Valley Tennis & Pickleball Center
  BOOK_LOCATION            Optional service location inside the selected club.
  BOOK_SURFACE_TYPE        Optional surface filter.
  BOOK_COURT               Optional exact court label.
  BOOK_COURT_PRIORITY      Comma-separated court priority order, for example 1,3,4,6,7,8
  BOOK_HOST_NAME           Optional host/member name override.
  BOOK_DATE                YYYY-MM-DD or MM/DD/YYYY. Leave blank to derive from BOOK_RELEASED_THROUGH_DATE + 1 day.
  BOOK_RELEASED_THROUGH_DATE
                           Latest date already released. Used to infer BOOK_DATE.
  BOOK_WAIT_FOR_RELEASE    Wait until the configured release time before searching.
  BOOK_RELEASE_DATE        Date for the release clock in the release timezone.
  BOOK_RELEASE_TIME        Time for the release clock. Default: 21:00
  BOOK_RELEASE_TIMEZONE    IANA timezone for the release clock. Default: America/New_York
  BOOK_TIME                Preferred start time. Default: 5:00 PM
  BOOK_FALLBACK_TIMES      Comma-separated fallback start times. Default: 4:00 PM
  BOOK_DURATION_MINUTES    Reservation duration. Default: 120
  DRY_RUN                  true stops after the slot-click preview. false submits the final confirmation.
  HEADLESS                 Run Chromium headless.
  SLOW_MO_MS               Playwright slow motion delay.
  TIMEOUT_MS               Base timeout for page waits.
`);
}

function buildConfig() {
  const clubUrl = process.env.CLUB_URL?.trim() || DEFAULT_CLUB_URL;
  const reserveUrl =
    process.env.RESERVE_URL?.trim() || new URL(DEFAULT_RESERVE_PATH, clubUrl).toString();
  const storageStatePath = path.resolve(
    process.cwd(),
    process.env.STORAGE_STATE_PATH?.trim() || "playwright/.auth/state.json",
  );

  return {
    clubUrl,
    reserveUrl,
    reserveDoUrl: new URL("/event/reserve-court-new-do", clubUrl).toString(),
    storageStatePath,
    username: process.env.CLUB_USERNAME?.trim() || "",
    password: process.env.CLUB_PASSWORD ?? "",
    department: process.env.BOOK_DEPARTMENT?.trim() || "Pickleball",
    clubName:
      process.env.BOOK_CLUB?.trim() || "Fountain Valley Tennis & Pickleball Center",
    locationName: process.env.BOOK_LOCATION?.trim() || "",
    surfaceType: process.env.BOOK_SURFACE_TYPE?.trim() || "",
    courtName: process.env.BOOK_COURT?.trim() || "",
    courtPriorities: parseCsvList(process.env.BOOK_COURT_PRIORITY ?? ""),
    hostName: process.env.BOOK_HOST_NAME?.trim() || "",
    bookDate: process.env.BOOK_DATE?.trim() || "",
    releasedThroughDate: process.env.BOOK_RELEASED_THROUGH_DATE?.trim() || "",
    waitForRelease: parseBoolean(process.env.BOOK_WAIT_FOR_RELEASE, false),
    releaseDate: process.env.BOOK_RELEASE_DATE?.trim() || "",
    releaseTime: process.env.BOOK_RELEASE_TIME?.trim() || "21:00",
    releaseTimeZone: process.env.BOOK_RELEASE_TIMEZONE?.trim() || "America/New_York",
    preferredTimes: [
      process.env.BOOK_TIME?.trim() || "5:00 PM",
      ...(process.env.BOOK_FALLBACK_TIMES ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean),
    ],
    durationMinutes: parseInteger(process.env.BOOK_DURATION_MINUTES, 120),
    dryRun: parseBoolean(process.env.DRY_RUN, true),
    headless: parseBoolean(process.env.HEADLESS, false),
    slowMoMs: parseInteger(process.env.SLOW_MO_MS, 50),
    timeoutMs: parseInteger(process.env.TIMEOUT_MS, 15_000),
    navigationTimeoutMs: parseInteger(process.env.TIMEOUT_MS, 15_000) * 3,
  };
}

function resolveBookingDate(config) {
  if (config.bookDate) {
    return parseDateOnly(config.bookDate, "BOOK_DATE");
  }

  if (config.releasedThroughDate) {
    return addDays(parseDateOnly(config.releasedThroughDate, "BOOK_RELEASED_THROUGH_DATE"), 1);
  }

  const now = new Date();
  return addDays(makeDateOnly(now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate()), 1);
}

async function maybeWaitForRelease(config) {
  if (!config.waitForRelease) {
    return;
  }

  const releaseDate = config.releaseDate
    ? parseDateOnly(config.releaseDate, "BOOK_RELEASE_DATE")
    : (() => {
        const today = getTimeZoneParts(new Date(), config.releaseTimeZone);
        return makeDateOnly(today.year, today.month, today.day);
      })();
  const releaseTime = parseTimeOfDay(config.releaseTime, "BOOK_RELEASE_TIME");
  const releaseInstant = zonedDateTimeToUtc(releaseDate, releaseTime, config.releaseTimeZone);
  const waitMs = releaseInstant.getTime() - Date.now();

  if (waitMs <= 0) {
    log(
      `Release time already passed (${formatInstant(releaseInstant, config.releaseTimeZone)} ${config.releaseTimeZone}). Continuing immediately.`,
    );
    return;
  }

  log(
    `Waiting until ${formatInstant(releaseInstant, config.releaseTimeZone)} ${config.releaseTimeZone} before searching.`,
  );
  await sleep(waitMs);
}

async function main() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    printHelp();
    return;
  }

  const config = buildConfig();
  const bookingDate = resolveBookingDate(config);
  const bookingDateIso = formatDateIso(bookingDate);

  log(
    `Targeting ${config.clubName} for ${config.department} on ${bookingDateIso} at ${config.preferredTimes
      .map((value) => formatTimeLabel(value))
      .join(" then ")} for ${config.durationMinutes} minutes.`,
  );
  if (config.courtPriorities.length > 0) {
    log(`Court priority: ${config.courtPriorities.join(", ")}`);
  }
  log(`Mode: ${config.dryRun ? "preview only" : "live confirm"}`);

  const browser = await chromium.launch({
    headless: config.headless,
    slowMo: config.slowMoMs,
  });

  const browserContextOptions = {
    viewport: { width: 1440, height: 1100 },
  };

  if (await fileExists(config.storageStatePath)) {
    browserContextOptions.storageState = config.storageStatePath;
  }

  const context = await browser.newContext(browserContextOptions);
  const page = await context.newPage();

  try {
    await ensureLoggedIn(page, context, config);
    const initialState = await getReservePageState(page);

    if (!initialState.hidden.userId || !initialState.hidden.token) {
      throw new Error("Could not read the reserve form hidden fields.");
    }

    const departmentOption = findOption(
      initialState.options.component,
      config.department,
      "BOOK_DEPARTMENT",
    );
    const clubOption = findOption(initialState.options.club, config.clubName, "BOOK_CLUB");
    const hostOption =
      findOption(initialState.options.host, config.hostName, "BOOK_HOST_NAME") ??
      getSelectedOption(initialState.options.host);

    if (!hostOption) {
      throw new Error("Could not determine the host/member for the reservation.");
    }

    await maybeWaitForRelease(config);

    const bootstrapPayload = buildSearchPayload({
      userId: initialState.hidden.userId,
      token: initialState.hidden.token,
      currentGuestCount: initialState.hidden.currentGuestCount,
      componentValue: departmentOption.value,
      clubValue: clubOption.value,
      locationValue: "-1",
      surfaceValue: "-1",
      courtValue: "-1",
      hostValue: hostOption.value,
      date: bookingDate,
      intervalMinutes: config.durationMinutes,
    });

    log(
      `Searching ${config.department} at ${clubOption.text} for ${formatDateForForm(
        bookingDate,
      )}.`,
    );
    let searchResult = await postSearch(page, config.reserveUrl, bootstrapPayload);
    if (searchResult.status >= 400) {
      throw new Error(`Search request failed with status ${searchResult.status}. ${searchResult.excerpt}`);
    }
    await applyReserveFragment(page, searchResult.html);

    const finalPayload = { ...bootstrapPayload };

    if (config.locationName) {
      const locationOption = findOption(
        searchResult.options.location,
        config.locationName,
        "BOOK_LOCATION",
      );
      finalPayload.location = locationOption.value;
    } else if (searchResult.selected.location) {
      finalPayload.location = searchResult.selected.location;
    }

    if (config.surfaceType) {
      const surfaceOption = findOption(
        searchResult.options.surface,
        config.surfaceType,
        "BOOK_SURFACE_TYPE",
      );
      finalPayload.surface = surfaceOption.value;
    } else if (searchResult.selected.surface) {
      finalPayload.surface = searchResult.selected.surface;
    }

    if (config.courtName) {
      const courtOption = findOption(searchResult.options.court, config.courtName, "BOOK_COURT");
      finalPayload.court = courtOption.value;
    } else if (searchResult.selected.court) {
      finalPayload.court = searchResult.selected.court;
    }

    if (
      finalPayload.location !== bootstrapPayload.location ||
      finalPayload.surface !== bootstrapPayload.surface ||
      finalPayload.court !== bootstrapPayload.court
    ) {
      log("Re-running search with the exact optional location/surface/court filters.");
      searchResult = await postSearch(page, config.reserveUrl, finalPayload);
      if (searchResult.status >= 400) {
        throw new Error(
          `Filtered search request failed with status ${searchResult.status}. ${searchResult.excerpt}`,
        );
      }
      await applyReserveFragment(page, searchResult.html);
    }

    if (!searchResult.slots.length) {
      const detail = searchResult.message || searchResult.excerpt || "No slots returned.";
      throw new Error(`No time slots were returned. ${detail}`);
    }

    const selectedSlotResult = chooseSlot(
      searchResult.slots,
      config.preferredTimes,
      config.courtPriorities,
    );
    if (!selectedSlotResult) {
      throw new Error(
        `The requested start times were not available. Available starts: ${summarizeAvailableTimes(
          searchResult.slots,
        )}`,
      );
    }

    const { slot, matchedTime, matchedCourtPriorityIndex } = selectedSlotResult;
    if (config.courtPriorities.length > 0 && !Number.isFinite(matchedCourtPriorityIndex)) {
      log(
        `No prioritized court was open at ${formatTimeLabel(
          matchedTime,
        )}; using the first remaining match.`,
      );
    }
    log(
      `Opening the preview for ${formatTimeLabel(matchedTime)} on ${slot.courtName || "an available court"}.`,
    );

    const previewPayload = buildPreviewPayload(finalPayload, searchResult, slot);
    const previewResult = await postPreview(page, config.reserveDoUrl, previewPayload);
    if (previewResult.status >= 400) {
      throw new Error(
        `Preview request failed with status ${previewResult.status}. ${previewResult.excerpt}`,
      );
    }
    if (!previewResult.hasPopup) {
      throw new Error(`Preview popup did not open. ${previewResult.excerpt}`);
    }

    await renderPreviewOverlay(page, previewResult.html);

    const dayTimeRow = previewResult.rows.find((row) => row.label === "Day/Time");
    const locationRow = previewResult.rows.find((row) => row.label === "Location");
    const eventDateRow = previewResult.rows.find((row) => row.label === "Event Date");
    const invoiceSummary = previewResult.invoices
      .map((invoice) => dedupeStrings([invoice.name, ...invoice.lines]).join(" | "))
      .filter(Boolean)
      .join(" ; ");

    log(
      `Preview ready: ${dayTimeRow?.value || formatTimeLabel(slot.timeText)} at ${
        locationRow?.value || clubOption.text
      } on ${eventDateRow?.value || formatDateForForm(bookingDate)}.`,
    );
    if (invoiceSummary) {
      log(`Preview invoice summary: ${invoiceSummary}`);
    }

    if (config.dryRun) {
      log("Stopping here because DRY_RUN=true. No final confirmation was submitted.");
      return;
    }

    log("Submitting the final confirmation.");
    let confirmationResult = await postConfirmation(page, config.reserveDoUrl, previewPayload, {
      is_confirmed: "1",
    });

    if (confirmationResult.availabilityOverrideAvailable) {
      log("The site requested the availability override confirmation. Submitting it.");
      confirmationResult = await postConfirmation(page, config.reserveDoUrl, previewPayload, {
        is_confirmed: "1",
        skipUserAvailability: "1",
      });
    }

    log(`Confirmation response received. ${confirmationResult.excerpt}`);
  } catch (error) {
    await fs.mkdir(path.resolve(process.cwd(), "playwright"), { recursive: true });
    await page.screenshot({
      path: path.resolve(process.cwd(), "playwright/error-last.png"),
      fullPage: true,
    });
    throw error;
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(`[book-court] ${error instanceof Error ? error.stack : String(error)}`);
  process.exitCode = 1;
});
