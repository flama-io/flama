/*!
 * Trimmed copy of the real express 5 `lib/express.js`.
 *
 * Express 5 removed `app.del()` and `req.param()` and switched the default
 * query parser; neither is visible here, because both are properties on an
 * object the package builds at runtime and express ships no declarations.
 */

var app = function () {};

app.prototype.use = function use() {
  return this;
};

app.prototype.listen = function listen() {
  return this;
};

module.exports = app;
