/*!
 * Trimmed copy of the real express 5.0.1 entry point.
 *
 * express 5 is still CommonJS and still ships no types of its own, so the
 * extractor can only report that it cannot read the surface. What moved since
 * 4.21.2 that this fixture keeps is the manifest shape: `engines.node >= 18`,
 * and the `body-parser`/`finalhandler` dependencies express 5 bumped to their
 * 2.x lines.
 */

var express = require('./lib/express.js');

express.Router = require('./lib/router/index.js').Router;
express.static = require('serve-static');

module.exports = express;
