// Turbopack loader for @sentinel/shared source files. That package is NodeNext TypeScript, so its
// relative imports say `./x.js` while the file on disk is `./x.ts`. Turbopack does not map the
// extension for files outside this app, so this strips `.js` from relative import specifiers.
module.exports = function sharedTsExt(source) {
  return source.replace(/(from\s+|import\s*\(\s*)(['"])(\.{1,2}\/[^'"]+?)\.js\2/g, '$1$2$3$2');
};
