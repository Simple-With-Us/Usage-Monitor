/**
 * centralTimestamp() is the "Released:" clock in TestFlight What to Test.
 *
 * The template is "Wed, Aug 12, 2026 at 1:15am": America/Chicago, 12-hour,
 * lowercase am/pm, no space before the meridiem, and no timezone suffix.
 * Intl may put a normal space or U+202F before AM/PM. Both fold away.
 *
 * 2026-08-12 06:15 UTC is 1:15am CDT. Nothing here calls App Store Connect.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { centralTimestamp } from "./asc-api.mjs";

const ONE_FIFTEEN_AM = new Date("2026-08-12T06:15:00.000Z");
const ONE_FIFTEEN_PM = new Date("2026-08-12T18:15:00.000Z");

test("centralTimestamp emits 1:15am with no CT suffix", () => {
  const stamp = centralTimestamp(ONE_FIFTEEN_AM);
  assert.equal(stamp, "Wed, Aug 12, 2026 at 1:15am");
  assert.match(stamp, /1:15am/);
  assert.equal(stamp.includes("CT"), false);
  assert.equal(stamp.includes(" AM"), false);
  assert.equal(stamp.includes("\u202f"), false);
});

test("centralTimestamp emits lowercase pm", () => {
  assert.equal(centralTimestamp(ONE_FIFTEEN_PM), "Wed, Aug 12, 2026 at 1:15pm");
});

test("centralTimestamp folds a narrow no-break space before the meridiem", () => {
  const Original = Intl.DateTimeFormat;
  Intl.DateTimeFormat = class extends Original {
    format(value) {
      return super.format(value).replace(/ ([AP]M)$/, "\u202f$1");
    }
  };
  try {
    assert.equal(centralTimestamp(ONE_FIFTEEN_AM), "Wed, Aug 12, 2026 at 1:15am");
    assert.equal(centralTimestamp(ONE_FIFTEEN_PM), "Wed, Aug 12, 2026 at 1:15pm");
  } finally {
    Intl.DateTimeFormat = Original;
  }
});
