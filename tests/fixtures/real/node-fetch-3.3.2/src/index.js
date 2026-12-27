// Trimmed copy of the real node-fetch 3.3.2 `src/index.js`: version 3 is an ES
// module with no `require` condition, so CommonJS callers of version 2 have
// nothing to load. The named exports are the same as version 2's.
export { FetchError, abortFetch, isFetchError } from './fetch-error.js';
export default function fetch(url, options) {
  return Promise.resolve({ url, options });
}
