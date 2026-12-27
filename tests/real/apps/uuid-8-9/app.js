// The sample app: CommonJS, taking the named `v4` export - the form that
// survived uuid 9 (uuid@9 still publishes the same `require` condition).
// uuid 9 is a breaking release for UMD and Node 10 consumers, which this app is
// not; see tests/real/README.md and the "uuid-8-9" row of cases.json.
const { v4: uuidv4 } = require("uuid");

module.exports = function newId() {
  return uuidv4();
};
