// The sample app: turns a duration string into milliseconds. The code of 2.1.3
// is that of 2.1.2.
const ms = require("ms");

module.exports = function timeout(value) {
  return ms(value);
};
