const fetch = require("node-fetch");

exports.get = (url) => fetch(url).then((answer) => answer.text());
