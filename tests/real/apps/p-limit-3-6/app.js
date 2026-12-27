// The sample app: CommonJS concurrency limiting. p-limit 4 dropped the
// CommonJS build (github.com/sindresorhus/p-limit - "pure ESM since v4").
const pLimit = require("p-limit");

const limit = pLimit(4);

module.exports = function all(tasks) {
  return Promise.all(tasks.map((task) => limit(task)));
};
