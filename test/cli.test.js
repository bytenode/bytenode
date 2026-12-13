"use strict";

const assert = require("assert").strict;
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { describe, it, before, after } = require("mocha");
const bytenode = require("../lib");
const packageJson = require("../package.json");
const { createTempDirectory, removeDirectory, runNode } = require("./helpers");

const cli = path.resolve(__dirname, "../lib/cli.js");

describe("Bytenode CLI", function () {
  let directory;

  before(() => {
    directory = createTempDirectory("bytenode-cli-");
  });
  after(() => {
    removeDirectory(directory);
  });

  it("prints help and version", () => {
    const help = runNode(cli, ["--help"]);
    const version = runNode(cli, ["--version"]);

    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Usage: bytenode/);
    assert.equal(version.status, 0, version.stderr);
    assert.ok(version.stdout.includes(`bytenode ${packageJson.version}`), version.stdout);
    const nodeVersion = process.versions.node.split(".").join("\\.");
    assert.match(version.stdout, new RegExp(`Node ${nodeVersion}\n`));
  });

  it("compiles an input file and reports missing files and syntax errors", () => {
    const source = path.join(directory, "input.js");
    fs.writeFileSync(source, "module.exports = 42;\n");

    const success = runNode(cli, ["--compile", source]);
    assert.equal(success.status, 0, success.stderr);
    assert.equal(require(path.join(directory, "input.jsc")), 42);

    const missing = runNode(cli, [
      "--compile",
      path.join(directory, "missing.js"),
    ]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Cannot find file/);

    const invalid = path.join(directory, "invalid.js");
    fs.writeFileSync(invalid, "const = ;\n");
    const failure = runNode(cli, ["-c", invalid]);
    assert.equal(failure.status, 1);
    assert.match(failure.stderr, /SyntaxError/);

    const withLoader = runNode(cli, ["--compile", source, "--loader"]);
    assert.equal(withLoader.status, 0, withLoader.stderr);
    assert.ok(fs.existsSync(path.join(directory, "input.loader.js")));
  });

  it("writes a source map when requested", () => {
    const source = path.join(directory, "mapped.js");
    fs.writeFileSync(source, "module.exports = 42;\n");

    const result = runNode(cli, ["--compile", "--source-map", source]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(fs.existsSync(path.join(directory, "mapped.jsc.map")));

    const stdin = runNode(cli, ["--compile", "--source-map", "-"], {
      input: "40 + 2;",
    });
    assert.equal(stdin.status, 1);
    assert.match(stdin.stderr, /requires one or more input files/);
  });

  it("forwards Node options and script arguments to the runtime", () => {
    const source = path.join(directory, "runtime.js");
    const compiled = path.join(directory, "runtime.jsc");
    fs.writeFileSync(
      source,
      'console.log(require("v8").getHeapStatistics().heap_size_limit);\n' +
        "console.log(JSON.stringify(process.argv.slice(2)));\n"
    );

    const compilation = runNode(cli, ["--compile", source]);
    assert.equal(compilation.status, 0, compilation.stderr);

    const scriptArguments = ["one"];

    for (const flag of ["--max-old-space-size=192", "--max_old_space_size=192"]) {
      const expected = spawnSync(
        process.execPath,
        [flag, source, ...scriptArguments],
        { encoding: "utf8" }
      );
      assert.equal(expected.status, 0, expected.stderr);

      for (const args of [
        [compiled, flag, ...scriptArguments],
        [flag, compiled, ...scriptArguments],
      ]) {
        const result = runNode(cli, args);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, expected.stdout);
      }

      const inherited = spawnSync(
        process.execPath,
        [flag, cli, compiled, ...scriptArguments],
        { encoding: "utf8" }
      );
      assert.equal(inherited.status, 0, inherited.stderr);
      assert.equal(inherited.stdout, expected.stdout);
    }

    const asScriptArgument = runNode(cli, [
      compiled,
      "--",
      "one",
      "--max-old-space-size=192",
    ]);
    assert.equal(asScriptArgument.status, 0, asScriptArgument.stderr);
    assert.deepEqual(
      JSON.parse(asScriptArgument.stdout.trim().split("\n")[1]),
      ["one", "--max-old-space-size=192"]
    );
  });

  it("keeps compiled cluster workers runnable when execArgv is replaced", () => {
    const source = path.join(directory, "cluster.js");
    const compiled = path.join(directory, "cluster.jsc");
    fs.writeFileSync(
      source,
      [
        'const cluster = require("cluster");',
        "const isPrimary = cluster.isPrimary === undefined ? cluster.isMaster : cluster.isPrimary;",
        "if (isPrimary) {",
        "  const setup = cluster.setupPrimary || cluster.setupMaster;",
        '  setup.call(cluster, { execArgv: ["--max-old-space-size=128"] });',
        "  const worker = cluster.fork();",
        '  worker.on("message", (message) => console.log(JSON.stringify(message)));',
        '  worker.on("exit", (code) => process.exit(code || 0));',
        "} else {",
        "  process.send({",
        "    execArgv: process.execArgv,",
        '    heapLimit: require("v8").getHeapStatistics().heap_size_limit',
        "  });",
        "  process.disconnect();",
        "}",
        "",
      ].join("\n")
    );

    const compilation = runNode(cli, ["--compile", source]);
    assert.equal(compilation.status, 0, compilation.stderr);

    const result = runNode(cli, [compiled]);
    assert.equal(result.status, 0, result.stderr);
    const message = JSON.parse(result.stdout.trim().split("\n").pop());
    assert.ok(message.execArgv.includes("--max-old-space-size=128"), result.stdout);
    assert.ok(
      message.execArgv.some((arg) => arg.endsWith(path.join("lib", "index.js"))),
      result.stdout
    );
    assert.ok(message.heapLimit > 0, result.stdout);
  });

  it("compiles stdin into a runnable plain-script cache", () => {
    const result = runNode(cli, ["--compile", "--no-module", "-"], {
      input: "40 + 2;",
      encoding: null,
    });

    assert.equal(result.status, 0, result.stderr && result.stderr.toString());
    assert.ok(Buffer.isBuffer(result.stdout));
    assert.equal(bytenode.runBytecode(result.stdout), 42);
  });
});
