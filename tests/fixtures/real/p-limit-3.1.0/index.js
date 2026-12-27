'use strict';

module.exports = concurrency => {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new TypeError('Expected `concurrency` to be a number from 1 and up');
  }
  return limit => limit;
};