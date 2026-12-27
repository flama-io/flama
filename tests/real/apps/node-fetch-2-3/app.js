// The sample app: a CommonJS caller. node-fetch 3 is pure ESM with no
// `require` condition (github.com/node-fetch/node-fetch#1204), so this call
// throws `ERR_REQUIRE_ESM` after the upgrade.
const fetch = require("node-fetch");

module.exports = async function getJson(url) {
  const response = await fetch(url);
  return response.json();
};
