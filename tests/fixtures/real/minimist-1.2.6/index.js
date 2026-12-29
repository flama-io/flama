// Trimmed copy of the real minimist entry point. 1.2.6 is the security fix for
// CVE-2021-44906 (prototype pollution through the parsed options object): the
// guard against special keys changed, and the public API did not.
module.exports = function minimist(args) {
  const parsed = { _: [] };
  for (const arg of Array.isArray(args) ? args : []) {
    const option = /^--([^=]+)=(.*)$/.exec(arg);
    if (option === null) parsed._.push(arg);
    else setKey(parsed, option[1].split("."), option[2]);
  }
  return parsed;
};

function setKey(obj, keys, value) {
  let o = obj;
  for (const key of keys.slice(0, -1)) {
    if (isConstructorOrProto(o, key)) return;
    o = o[key] ??= {};
  }
  const key = keys[keys.length - 1];
  if (isConstructorOrProto(o, key)) return;
  o[key] = value;
}

function isConstructorOrProto(obj, key) {
  return (key === "constructor" && typeof obj[key] === "function") || key === "__proto__";
}
