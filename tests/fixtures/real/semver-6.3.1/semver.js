// Trimmed copy of the real semver 6.3.1 entry point: no types of its own, and
// the whole API is a series of CommonJS `exports.<name> = ...` assignments
// over re-required internal modules.
exports = module.exports = SemVer

var parse = require('./functions/parse')
var compare = require('./functions/compare')
var valid = require('./functions/valid')
var clean = require('./functions/clean')

function SemVer(version, options) {
  this.raw = version
  this.options = options
}

SemVer.parse = parse
SemVer.compare = compare
SemVer.valid = valid
SemVer.clean = clean

module.exports = SemVer