"use strict";

const assert = require("node:assert/strict");
const expand = require("brace-expansion");
const minimatch = require("minimatch");
const serialize = require("serialize-javascript");
const { v4: uuidv4 } = require("uuid");

assert.deepEqual(expand("a{b,c}"), ["ab", "ac"]);
assert.equal(minimatch("foo.js", "{foo,bar}.js"), true);
assert.match(serialize({ safe: true }), /safe/);
assert.match(uuidv4(), /^[0-9a-f-]{36}$/);

console.log("dependency override compatibility: ok");
