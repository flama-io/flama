// The sample app: an Express service written against the 4.x API.
//
// `app.del()` is the call Express 5 removed (expressjs.com/guides/migrating-to-express-5.x.html),
// so this app is genuinely broken by the upgrade. Express ships no type
// declarations for either version, so nothing Flama reads today can prove
// that - see tests/real/README.md and the "express-4-5" row of cases.json.
const express = require("express");

const app = express();

app.get("/health", (request, response) => response.json({ ok: true }));
app.del("/cache/:key", (request, response) => response.json({ deleted: request.params.key }));

module.exports = app;
