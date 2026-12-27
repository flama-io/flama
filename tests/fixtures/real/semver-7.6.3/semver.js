// Trimmed copy of the real semver 7.6.3 `semver.js`: the same function names
// version 6 exported (`parse`, `compare`, `valid`, `clean`, `satisfies`), now
// as plain assignments on `exports` rather than on the constructor.
const satisfies = require('./functions/satisfies');
const valid = require('./functions/valid');
const clean = require('./functions/clean');

exports.satisfies = satisfies;
exports.valid = valid;
exports.clean = clean;
