const express = require("express");

const app = express();
app.get("/old", (request, response) => response.redirect("back"));
app.del("/item", (request, response) => response.send("gone"));
module.exports = app;
