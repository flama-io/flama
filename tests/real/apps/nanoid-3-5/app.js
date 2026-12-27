// The sample app: CommonJS id generation. nanoid 5 dropped the `require`
// condition and the CommonJS build (github.com/ai/nanoid - v4/v5 release notes).
const { nanoid } = require("nanoid");

module.exports = function newRequestId() {
  return nanoid(21);
};
