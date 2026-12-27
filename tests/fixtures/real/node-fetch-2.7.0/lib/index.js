// Trimmed copy of the real node-fetch 2.7.0 entry point. Version 2 ships no
// type declarations of its own — the app has to install `@types/node-fetch` —
// so what is here is CommonJS assignments over `require`d classes.
'use strict';

var Headers = require('./headers.js');
var Response = require('./response.js');
var Request = require('./request.js');

exports.Headers = Headers;
exports.Response = Response;
exports.Request = Request;
exports.default = fetchImpl;

function fetchImpl(url, options) {
  return Promise.resolve(new Response());
}