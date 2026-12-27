/*!
 * Trimmed copy of the real express 4 `lib/express.js`: the application
 * factory that `module.exports` points at.
 */

var app = function () {};

app.prototype.use = function use() {
  return this;
};

app.prototype.listen = function listen() {
  return this;
};

module.exports = app;