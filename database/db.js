
"use strict";

require("dotenv").config();
const { Pool } = require("pg");

// Historic 16 Stripe sandbox orders belong to the existing development DB.
// Never allow production code to connect to that database.
const database = process.env.DB_NAME || "yearbe";
const mode = process.env.NODE_ENV || "development";

if (mode === "production") {
  if (database !== "yearbe_live" || process.env.YEARBE_DATA_ENV !== "live") {
    throw new Error(
      "Production database blocked. Set DB_NAME=yearbe_live and YEARBE_DATA_ENV=live."
    );
  }
} else if (database === "yearbe_live") {
  throw new Error(
    "Development/test processes cannot connect to yearbe_live."
  );
}

const pool = new Pool({
  host: process.env.DB_HOST || "localhost",
  port: Number(process.env.DB_PORT || 5432),
  user: process.env.DB_USER || "postgres",
  password: process.env.DB_PASSWORD,
  database,
  ssl: false
});

module.exports = pool;
