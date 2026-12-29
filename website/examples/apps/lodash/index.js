const _ = require("lodash");

exports.settings = (given) => _.defaultsDeep(given, { retries: 3 });
