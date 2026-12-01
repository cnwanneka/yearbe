
"use strict";

// Save this file as scripts/updateBedsheetPrices.js
//
// Run from the Yearbe project root:
// node scripts/updateBedsheetPrices.js --check
// node scripts/updateBedsheetPrices.js --apply
//
// Updates bedsheet prices and related test fixtures.
// Does not modify orders, stock, reservations or CJ prices.

const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const mode = process.argv[2] || "--check";

if (
  !["--check", "--apply"].includes(mode) ||
  process.argv.length > 3
) {
  console.error(
    "Usage: node scripts/updateBedsheetPrices.js [--check | --apply]"
  );
  process.exit(1);
}

const PRICES = [
  {
    title: "White Fitted Single Bedsheet",
    oldPence: 299,
    newPence: 999
  },
  {
    title: "White Fitted Double Bedsheet",
    oldPence: 499,
    newPence: 1199
  }
];

const TEST_FILES = [
  "tests/bedsheetLaunch.test.js",
  "tests/bedsheetStock.test.js",
  "tests/bedsheetPaymentStockIntegration.test.js",
  "tests/bedsheetAbandonment.test.js",
  "tests/yearbeEnvironment.test.js"
];

// Previous test totals and their new equivalents.
const TEST_REPLACEMENTS = [
  ["1097", "3197"],
  ["798", "2198"],
  ["598", "1998"],
  ["299", "999"],
  ["499", "1199"],
  ["10.97", "31.97"],
  ["7.98", "21.98"],
  ["5.98", "19.98"],
  ["2.99", "9.99"],
  ["4.99", "11.99"]
];

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function replaceUniqueValue(
  source,
  title,
  oldValue,
  newValue,
  kind
) {
  if (kind === "jsx") {
    let matches = 0;

    const updated = source.replace(
      /(<Product\b[\s\S]*?\/>)/g,
      block => {
        if (!block.includes(`title="${title}"`)) {
          return block;
        }

        matches++;

        const pricePattern =
          /\bprice=(['"])(\d+\.\d{2})\1/;

        const found = block.match(pricePattern);

        if (!found) {
          throw new Error(
            `No price attribute for ${title}`
          );
        }

        const current = Number(found[2]);

        if (
          current !== oldValue / 100 &&
          current !== newValue / 100
        ) {
          throw new Error(
            `Unexpected price for ${title}: £${current}`
          );
        }

        return block.replace(
          pricePattern,
          (_full, quote) =>
            `price=${quote}${(newValue / 100).toFixed(2)}${quote}`
        );
      }
    );

    if (matches !== 1) {
      throw new Error(
        `Expected one product card for ${title}; found ${matches}`
      );
    }

    return updated;
  }

  const regex = new RegExp(
    `(["']${escapeRegex(title)}["']\\s*:\\s*)(\\d+)\\b`,
    "g"
  );

  let matches = 0;

  const updated = source.replace(
    regex,
    (_full, before, amount) => {
      matches++;

      if (
        Number(amount) !== oldValue &&
        Number(amount) !== newValue
      ) {
        throw new Error(
          `Unexpected price for ${title}: ${amount}p`
        );
      }

      return `${before}${newValue}`;
    }
  );

  if (matches !== 1) {
    throw new Error(
      `Expected one price entry for ${title}; found ${matches}`
    );
  }

  return updated;
}

function updateCards(source) {
  return PRICES.reduce(
    (result, price) =>
      replaceUniqueValue(
        result,
        price.title,
        price.oldPence,
        price.newPence,
        "jsx"
      ),
    source
  );
}

function updatePriceTable(source) {
  return PRICES.reduce(
    (result, price) =>
      replaceUniqueValue(
        result,
        price.title,
        price.oldPence,
        price.newPence,
        "table"
      ),
    source
  );
}

function replaceNumberToken(
  source,
  oldText,
  newText
) {
  const literal = escapeRegex(oldText);

  const escapedDecimal = oldText.includes(".")
    ? `${escapeRegex(oldText.split(".")[0])}\\\\\\.${escapeRegex(oldText.split(".")[1])}`
    : null;

  let updated = source;

  // Update decimal values inside test regexes.
  if (escapedDecimal) {
    updated = updated.replace(
      new RegExp(
        `(?<![0-9])${escapedDecimal}(?![0-9])`,
        "g"
      ),
      newText.replace(".", "\\.")
    );
  }

  return updated.replace(
    new RegExp(
      `(?<![0-9])${literal}(?![0-9])`,
      "g"
    ),
    newText
  );
}

function updateTests(source) {
  return TEST_REPLACEMENTS.reduce(
    (result, [oldValue, newValue]) =>
      replaceNumberToken(
        result,
        oldValue,
        newValue
      ),
    source
  );
}

const updates = [
  ["src/components/Home.js", updateCards],

  [
    "services/bedsheetCatalogue.js",
    updatePriceTable
  ],

  [
    "src/components/BedsheetFreeDeliverySummary.js",
    updatePriceTable
  ],

  ...TEST_FILES.map(file => [
    file,
    updateTests
  ])
];

function prepareUpdates() {
  const prepared = [];

  for (const [relative, transform] of updates) {
    const filename = path.join(
      root,
      relative
    );

    if (!fs.existsSync(filename)) {
      throw new Error(
        `Required file missing: ${relative}`
      );
    }

    const oldContent = fs.readFileSync(
      filename,
      "utf8"
    );

    const newContent = transform(oldContent);

    prepared.push({
      relative,
      filename,
      oldContent,
      newContent
    });
  }

  return prepared;
}

async function assertNoUnfinishedCheckouts() {
  // Older pending orders must be reconciled before
  // changing the prices used for new checkouts.

  require("dotenv").config();

  if (
    process.env.NODE_ENV === "production" ||
    (process.env.DB_NAME || "yearbe").toLowerCase()
      !== "yearbe"
  ) {
    throw new Error(
      "Price update is allowed only in the yearbe development environment."
    );
  }

  const pool = require("../database/db");

  try {
    const { rows } = await pool.query(`
      SELECT

        (
          SELECT COUNT(*)::int
          FROM yearbe_bedsheet_orders
          WHERE status = 'pending'
        ) AS pending_orders,

        (
          SELECT COUNT(*)::int
          FROM yearbe_bedsheet_stock_reservations
          WHERE status = 'reserved'
        ) AS reserved_checkouts
    `);

    const {
      pending_orders: pending,
      reserved_checkouts: reserved
    } = rows[0];

    if (pending !== 0 || reserved !== 0) {
      throw new Error(
        `STOP: ${pending} pending orders, ` +
        `${reserved} reservations. ` +
        "Reconcile them before changing prices."
      );
    }

  } finally {
    await pool.end();
  }
}

async function main() {
  // Validate every file before writing anything.
  const all = prepareUpdates();

  const changes = all.filter(
    item =>
      item.oldContent !== item.newContent
  );

  console.log(
    "Single: £2.99 → £9.99"
  );

  console.log(
    "Double: £4.99 → £11.99"
  );

  console.log(
    "Delivery: FREE (unchanged)"
  );

  console.log(
    "Files needing changes:",
    changes.length
  );

  for (const item of changes) {
    console.log(
      "  -",
      item.relative
    );
  }

  if (mode === "--check") {
    console.log(
      "CHECK ONLY: no changes have been made."
    );
    return;
  }

  if (changes.length === 0) {
    console.log(
      "All bedsheet prices are already up to date."
    );
    return;
  }

  await assertNoUnfinishedCheckouts();

  // Back up files outside the Git repository.
  const backup = fs.mkdtempSync(
    path.join(
      path.dirname(root),
      "yearbe-price-backup-"
    )
  );

  for (const item of changes) {
    const destination = path.join(
      backup,
      item.relative
    );

    fs.mkdirSync(
      path.dirname(destination),
      { recursive: true }
    );

    fs.copyFileSync(
      item.filename,
      destination
    );
  }

  const written = [];

  try {
    for (const item of changes) {
      fs.writeFileSync(
        item.filename,
        item.newContent,
        "utf8"
      );

      written.push(item);
    }

  } catch (error) {
    // Restore files if a write fails.
    for (const item of written.reverse()) {
      fs.writeFileSync(
        item.filename,
        item.oldContent,
        "utf8"
      );
    }

    throw error;
  }

  console.log(
    "Prices updated successfully."
  );

  console.log(
    "Backups saved to:",
    backup
  );

  console.log(
    "Historical orders and inventory were not changed."
  );

  console.log(
    "Next: node --test tests/*.test.js"
  );
}

main().catch(error => {
  console.error(
    "PRICE UPDATE STOPPED:",
    error.message
  );

  process.exitCode = 1;
});
