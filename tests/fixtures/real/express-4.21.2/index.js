/*!
 * Trimmed copy of the real express 4.21.2 entry point.
 *
 * express ships no types at all: the public surface is a CommonJS
 * `module.exports` assignment, so the extractor can only report that it cannot
 * read it — not invent an empty API.
 */

var express = require('./lib/express.js');

express.Router = require('./lib/router/index.js').Router;
express.static = require('serve-static');

module.exports = express;