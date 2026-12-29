const semver = require("semver");

exports.fits = (version) => semver.satisfies(version, "^1.2.0");
