'use strict';

const ansiRegex = require('ansi-regex');

module.exports = string => String(string).replace(ansiRegex(), '');