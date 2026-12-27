// Trimmed copy of the real uuid 9.0.1 `dist/index.js` (the `require` entry):
// still no types of its own, still getter re-exports of the internal modules.
"use strict";

Object.defineProperty(exports, "__esModule", {
  value: true,
});

const NIL = "00000000-0000-0000-0000-000000000000";
const version = 9;

const v1 = function v1(options, buffer, offset) {
  return "uuid";
};
const v4 = function v4(options, buffer, offset) {
  return "uuid";
};
const validate = function validate(uuid) {
  return false;
};
const stringify = function stringify(array) {
  return "uuid";
};
const parse = function parse(uuid) {
  return [];
};

Object.defineProperty(exports, "NIL", {
  enumerable: true,
  get: function () {
    return NIL;
  },
});
Object.defineProperty(exports, "version", {
  enumerable: true,
  get: function () {
    return version;
  },
});
Object.defineProperty(exports, "v1", {
  enumerable: true,
  get: function () {
    return v1;
  },
});
Object.defineProperty(exports, "v4", {
  enumerable: true,
  get: function () {
    return v4;
  },
});
Object.defineProperty(exports, "validate", {
  enumerable: true,
  get: function () {
    return validate;
  },
});
Object.defineProperty(exports, "stringify", {
  enumerable: true,
  get: function () {
    return stringify;
  },
});
Object.defineProperty(exports, "parse", {
  enumerable: true,
  get: function () {
    return parse;
  },
});
